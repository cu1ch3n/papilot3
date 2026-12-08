import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// Keep ChatView's first React Compiler transform out of individual test timeouts.
import "~/components/ChatView";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import {
  notifyThreadLayoutsChanged,
  registerThreadLayout,
  type ThreadLayoutProps,
} from "~/extensions/threadLayout";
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

/**
 * Minimal generic thread layout stub exercising Seam W9:
 * - Sibling primary pane advertising `data-active-surface-keyshortcuts="Q"`
 * - Portal-mounted docked chat host keyed by `chatInstanceKey`
 * - Toggleable hidden chat state that sets `BackgroundThreadContext`
 */
function StubExtensionLayout(
  props: ThreadLayoutProps & {
    readonly onMount?: () => void;
    readonly onUnmount?: () => void;
  },
) {
  const { chat, chatInstanceKey, onMount, onUnmount } = props;
  const [siblingToolActive, setSiblingToolActive] = useState(false);
  const [siblingFindOpen, setSiblingFindOpen] = useState(false);
  const [chatHidden, setChatHidden] = useState(false);
  const siblingRef = useRef<HTMLElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const hostsRef = useRef<Map<string, HTMLDivElement> | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const callbacksRef = useRef({ onMount, onUnmount });

  useEffect(() => {
    callbacksRef.current.onMount?.();
    return () => {
      callbacksRef.current.onUnmount?.();
    };
  }, []);

  useLayoutEffect(() => {
    let map = hostsRef.current;
    if (map === null) {
      map = new Map();
      hostsRef.current = map;
    }
    let currentHost = map.get(chatInstanceKey);
    if (!currentHost) {
      currentHost = document.createElement("div");
      currentHost.dataset.stubChatHost = chatInstanceKey;
      currentHost.className = "flex min-h-0 flex-1 flex-col";
      map.set(chatInstanceKey, currentHost);
    }
    const slot = slotRef.current;
    if (slot && currentHost.parentNode !== slot) {
      slot.replaceChildren(currentHost);
    }
    setHost(currentHost);
  }, [chatInstanceKey]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-chat-docked]")) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setSiblingFindOpen(true);
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "q") {
        event.preventDefault();
        setSiblingToolActive(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div data-stub-thread-layout="true" className="flex h-full w-full overflow-hidden">
      <section
        ref={siblingRef}
        data-stub-sibling-surface="true"
        data-active-surface-keyshortcuts="Q"
        aria-keyshortcuts="Q"
        tabIndex={0}
        className="flex min-w-0 flex-1 flex-col p-3"
      >
        <button
          type="button"
          data-testid="stub-tool-button"
          aria-pressed={siblingToolActive}
          onClick={() => setSiblingToolActive((value) => !value)}
        >
          Sibling tool
        </button>
        <button
          type="button"
          data-testid="stub-toggle-chat"
          onClick={() => setChatHidden((value) => !value)}
        >
          {chatHidden ? "Show chat" : "Hide chat"}
        </button>
        {siblingFindOpen ? (
          <div data-stub-sibling-find="true">
            <button
              type="button"
              data-testid="stub-close-find"
              onClick={() => setSiblingFindOpen(false)}
            >
              Close sibling find
            </button>
          </div>
        ) : null}
      </section>
      <div
        ref={slotRef}
        data-stub-chat-slot="true"
        hidden={chatHidden}
        inert={chatHidden}
        className="flex min-h-0 w-[420px] flex-col border-l border-border"
      />
      {host
        ? createPortal(
            <BackgroundThreadContext value={chatHidden}>
              <div className="flex min-h-0 flex-1 flex-col">{chat}</div>
            </BackgroundThreadContext>,
            host,
            chatInstanceKey,
          )
        : null}
    </div>
  );
}

describe("ThreadRouteView Seam W9 integration", () => {
  it("switches a mounted thread layout live when notifyThreadLayoutsChanged fires", async () => {
    await page.viewport(1280, 800);
    const threadId = ThreadId.make("thread-live-layout-toggle");
    using _environment = installFakeEnvironment([threadWithHistory(threadId, 1)]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    let layoutEnabled = false;
    const unregisterLayout = registerThreadLayout("test-live-toggle", () =>
      layoutEnabled ? (layoutProps) => <StubExtensionLayout {...layoutProps} /> : null,
    );

    try {
      const router = getRouter(
        createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
      );
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });

      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      expect(document.querySelector('[data-stub-thread-layout="true"]')).toBeNull();

      // Enable the layout while the thread stays mounted and notify the registry.
      await act(async () => {
        layoutEnabled = true;
        notifyThreadLayoutsChanged();
      });
      await expect
        .poll(() => document.querySelector('[data-stub-thread-layout="true"]'))
        .not.toBeNull();

      // Disable the layout again while mounted: it must revert to the default unwrapped ChatView.
      await act(async () => {
        layoutEnabled = false;
        notifyThreadLayoutsChanged();
      });
      await expect
        .poll(() => document.querySelector('[data-stub-thread-layout="true"]'))
        .toBeNull();
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
    } finally {
      unregisterLayout();
    }
  });

  it("routes body-focused sibling keys, Mod+F, and hidden-chat typing/paste through real ChatView guards", async () => {
    await page.viewport(1280, 800);
    const threadId = ThreadId.make("thread-seam-live-shortcuts");
    using _environment = installFakeEnvironment([threadWithHistory(threadId, 2)], {
      threadFind: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const unregisterLayout = registerThreadLayout("test-generic-shortcuts", (context) =>
      context.projectId === PROJECT_ID
        ? (layoutProps) => <StubExtensionLayout {...layoutProps} />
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
        .poll(() => document.querySelector('[data-stub-thread-layout="true"]'))
        .not.toBeNull();

      // Wait for ChatComposer's initial mount auto-focus to finish before blurring to body so
      // it cannot steal focus mid-keystroke; 'q' advertised via data-active-surface-keyshortcuts
      // must reach the sibling surface and NOT type into ChatComposer.
      await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      expect(document.activeElement).toBe(document.body);

      await userEvent.keyboard("q");
      await expect
        .element(page.getByTestId("stub-tool-button"))
        .toHaveAttribute("aria-pressed", "true");
      expect(readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, threadId))).toBe("");

      // Mod+F from document.body and sibling surface must NOT open real ThreadFindBar.
      const mod = isMacPlatform(navigator.platform)
        ? { metaKey: true, ctrlKey: false }
        : { metaKey: false, ctrlKey: true };
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", ...mod, bubbles: true }),
      );
      await expect
        .poll(() => document.querySelector('[data-stub-sibling-find="true"]'))
        .not.toBeNull();
      expect(document.querySelector("[data-thread-find-bar]")).toBeNull();

      await userEvent.click(page.getByTestId("stub-close-find"));
      await expect.poll(() => document.querySelector('[data-stub-sibling-find="true"]')).toBeNull();

      const sibling = document.querySelector('[data-stub-sibling-surface="true"]') as HTMLElement;
      sibling.focus();
      sibling.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", ...mod, bubbles: true }),
      );
      await expect
        .poll(() => document.querySelector('[data-stub-sibling-find="true"]'))
        .not.toBeNull();
      expect(document.querySelector("[data-thread-find-bar]")).toBeNull();
      await userEvent.click(page.getByTestId("stub-close-find"));

      // Hide the docked chat pane (BackgroundThreadContext=true): stray letters AND pastes must
      // NOT reach the hidden composer.
      await userEvent.click(page.getByTestId("stub-toggle-chat"));
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      await userEvent.keyboard("a");
      const pasteData = new DataTransfer();
      pasteData.setData("text/plain", "hidden-paste");
      window.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: pasteData, bubbles: true, cancelable: true }),
      );
      expect(readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, threadId))).toBe("");

      // Unhide chat, focus inside docked ChatView: Mod+F opens real ThreadFindBar.
      await userEvent.click(page.getByTestId("stub-toggle-chat"));
      const composer = document.querySelector('[data-testid="composer-editor"]') as HTMLElement;
      composer.focus();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", ...mod, bubbles: true }),
      );
      await expect.poll(() => document.querySelector("[data-thread-find-bar]")).not.toBeNull();
      expect(document.querySelector('[data-stub-sibling-find="true"]')).toBeNull();

      // Hide chat while ThreadFindBar is open: pressing Escape over the visible sibling surface
      // must NOT close the hidden chat's Find bar or prevent Escape from reaching the sibling.
      await userEvent.click(page.getByTestId("stub-toggle-chat"));
      await expect
        .poll(() => document.querySelector('[data-stub-chat-slot="true"]')?.hasAttribute("hidden"))
        .toBe(true);
      sibling.focus();
      const escOverSibling = new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      });
      sibling.dispatchEvent(escOverSibling);
      expect(escOverSibling.defaultPrevented).toBe(false);

      // Show chat again: ThreadFindBar must still be open until Escape is pressed while visible.
      await userEvent.click(page.getByTestId("stub-toggle-chat"));
      expect(document.querySelector("[data-thread-find-bar]")).not.toBeNull();

      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector("[data-thread-find-bar]")).toBeNull();
      composer.focus();
      await userEvent.keyboard("q");
      await expect
        .poll(() => readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, threadId)))
        .toContain("q");
    } finally {
      unregisterLayout();
    }
  });

  it("keeps a project-only layout claimed through the empty-redirect intermediate state without unwrapping or remounting", async () => {
    await page.viewport(1280, 800);
    const draftId = DraftId.make("draft-seam-promote-intermediate");
    const threadId = ThreadId.make("thread-seam-promote-intermediate");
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

    const unregisterLayout = registerThreadLayout("test-project-only-intermediate", (context) => {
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
          <StubExtensionLayout
            {...layoutProps}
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
      const hostBefore = document.querySelector(
        `[data-stub-chat-host="${draftId}"]`,
      ) as HTMLElement;
      expect(hostBefore).not.toBeNull();
      expect(layoutMountCount).toBe(1);
      expect(layoutUnmountCount).toBe(0);

      // Clear draftSession BEFORE the server shell row arrives.
      const promotedRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
      await act(async () => {
        const store = useComposerDraftStore.getState();
        store.markDraftThreadPromoting(draftId, promotedRef);
        store.finalizePromotedDraftThread(draftId);
      });

      expect(seenClaims.every((entry) => entry.claimed)).toBe(true);
      expect(layoutMountCount).toBe(1);
      expect(layoutUnmountCount).toBe(0);
      expect(document.querySelector(`[data-stub-chat-host="${draftId}"]`)).toBe(hostBefore);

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
      expect(document.querySelector(`[data-stub-chat-host="${draftId}"]`)).toBe(hostBefore);
      expect(new Set(seenInstanceKeys)).toEqual(new Set([draftId]));
    } finally {
      unregisterLayout();
    }
  });

  it("preserves the exact live ChatView DOM instance across draft-to-server promotion through ThreadRouteView", async () => {
    await page.viewport(1280, 800);
    const draftId = DraftId.make("draft-seam-promote-live");
    const threadId = ThreadId.make("thread-seam-promote-live");
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const seenInstanceKeys: string[] = [];
    let layoutMountCount = 0;
    let layoutUnmountCount = 0;

    const unregisterLayout = registerThreadLayout("test-project-only-live", (context) => {
      if (context.projectId !== PROJECT_ID) return null;
      return (layoutProps) => {
        seenInstanceKeys.push(layoutProps.chatInstanceKey);
        return (
          <StubExtensionLayout
            {...layoutProps}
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
