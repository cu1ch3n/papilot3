import {
  EnvironmentId,
  type KeybindingCommand,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { ChatComposerHandle } from "./ChatComposer";
import { ChatRightPanel } from "./ChatRightPanel";
import { RightPanelMaximizeControl } from "./PanelLayoutControls";
import { useChatShortcuts } from "./useChatShortcuts";

vi.mock("~/env", () => ({ isElectron: true }));

function makeCtrlKeybinding(key: string, command: KeybindingCommand, shiftKey = false) {
  return {
    command,
    shortcut: { key, metaKey: false, ctrlKey: true, shiftKey, altKey: false, modKey: false },
  };
}

function DockedRightPanelMaximizeHarness() {
  const [maximized, setMaximized] = useState(false);
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const keybindings: ResolvedKeybindingsConfig = [
    makeCtrlKeybinding("m", "rightPanel.toggleMaximized", true),
  ];

  useChatShortcuts({
    enabled: true,
    keybindings,
    scriptKeybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      rightPanelOpen: true,
      isWeb: true,
      isDesktop: false,
      modelPickerOpen: false,
    }),
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: () => false,
        isModelPickerOpen: () => false,
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => undefined,
    commands: {
      "rightPanel.toggleMaximized": () => {
        setMaximized((current) => !current);
      },
    },
    fallback: () => undefined,
  });

  return (
    <div
      ref={setWorkspaceLayoutElement}
      data-chat-docked="true"
      className="relative flex h-full w-full overflow-hidden bg-background"
    >
      <div
        data-chat-column
        data-chat-column-maximized-away={maximized ? "true" : "false"}
        inert={maximized}
        className={maximized ? "w-0 flex-none overflow-hidden" : "flex min-w-0 flex-1 flex-col"}
      >
        <div data-testid="chat-column-body">Chat messages</div>
      </div>
      <ChatRightPanel
        sheet={false}
        inlineLayoutControls
        workspaceLayoutElement={workspaceLayoutElement}
        widthStorageKey="papilot:test:right-panel-width"
        sheetAnimationDurationMs={0}
        onCloseSheet={() => undefined}
        open
        maximized={maximized}
        keybindings={keybindings}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          rightPanelOpen: true,
          isWeb: true,
          isDesktop: false,
          modelPickerOpen: false,
        })}
        layoutControls={
          <RightPanelMaximizeControl
            maximized={maximized}
            onToggle={() => setMaximized((current) => !current)}
            shortcutLabel="Ctrl+Shift+M"
          />
        }
        surfaces={[{ id: "diff", kind: "diff" }]}
        selectionScope="thread-1"
        environmentId={EnvironmentId.make("env-test")}
        activeSurfaceId="diff"
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        desktopByTabId={{}}
        previewRuntimeTabId={(tabId) => tabId}
        terminalLabelsById={new Map()}
        onActivate={() => undefined}
        onKeepFile={() => undefined}
        onCloseSurface={() => undefined}
        onCloseSelectedSurfaces={() => undefined}
        onOpenInMainView={() => undefined}
        onRenameDevice={() => undefined}
        onCloseOtherSurfaces={() => undefined}
        onCloseSurfacesToRight={() => undefined}
        onCloseAllSurfaces={() => undefined}
        onMoveSurfaces={() => undefined}
        onCopyFilePath={() => undefined}
        onAddBrowser={() => undefined}
        onAddBrowserInProfile={() => undefined}
        onDuplicateBrowser={() => undefined}
        onAddTerminal={() => undefined}
        onAddDiff={() => undefined}
        onAddFiles={() => undefined}
        onAddPullRequest={() => undefined}
        onAddPullRequests={() => undefined}
        onAddDevice={() => undefined}
        browserAvailable={false}
        deviceAvailable={false}
        terminalAvailable={false}
        diffAvailable
        filesAvailable={false}
        pullRequestAvailable={false}
        pullRequestsAvailable={false}
      >
        <div data-testid="inline-diff-panel">Diff surface</div>
      </ChatRightPanel>
    </div>
  );
}

describe("ChatRightPanel docked inline layout controls", () => {
  it("keeps restore reachable by click and keyboard when maximized", async () => {
    const container = document.createElement("div");
    container.style.width = "720px";
    container.style.height = "720px";

    await using screen = await render(<DockedRightPanelMaximizeHarness />, { container });

    const chatColumn = screen.container.querySelector("[data-chat-column]") as HTMLElement;
    expect(chatColumn.getAttribute("data-chat-column-maximized-away")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Maximize panel" }));
    expect(chatColumn.getAttribute("data-chat-column-maximized-away")).toBe("true");
    expect(chatColumn.hasAttribute("inert")).toBe(true);

    const restoreBtn = screen.getByRole("button", { name: "Restore panel size" });
    await expect.element(restoreBtn).toBeVisible();
    await userEvent.click(restoreBtn);
    expect(chatColumn.getAttribute("data-chat-column-maximized-away")).toBe("false");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "m",
        code: "KeyM",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    await expect
      .poll(() => chatColumn.getAttribute("data-chat-column-maximized-away"))
      .toBe("true");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "m",
        code: "KeyM",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    await expect
      .poll(() => chatColumn.getAttribute("data-chat-column-maximized-away"))
      .toBe("false");
  });

  it("does not claim the Electron desktop title bar when docked with inlineLayoutControls, while keeping upstream default unchanged", async () => {
    const container = document.createElement("div");
    container.style.width = "720px";
    container.style.height = "720px";

    function TitleBarOwnershipHarness(props: { readonly inlineLayoutControls: boolean }) {
      const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(
        null,
      );
      return (
        <div
          ref={setWorkspaceLayoutElement}
          className="relative flex h-full w-full overflow-hidden bg-background"
        >
          <ChatRightPanel
            sheet={false}
            inlineLayoutControls={props.inlineLayoutControls}
            workspaceLayoutElement={workspaceLayoutElement}
            widthStorageKey="papilot:test:right-panel-titlebar-width"
            sheetAnimationDurationMs={0}
            onCloseSheet={() => undefined}
            open
            maximized={false}
            keybindings={[]}
            getShortcutContext={() => ({
              terminalFocus: false,
              terminalOpen: false,
              previewFocus: false,
              previewOpen: false,
              rightPanelOpen: true,
              isWeb: false,
              isDesktop: true,
              modelPickerOpen: false,
            })}
            layoutControls={
              <RightPanelMaximizeControl
                maximized={false}
                onToggle={() => undefined}
                shortcutLabel={null}
              />
            }
            surfaces={[{ id: "diff", kind: "diff" }]}
            selectionScope="thread-titlebar-1"
            environmentId={EnvironmentId.make("env-test")}
            activeSurfaceId="diff"
            pendingSurfaceIds={new Set()}
            previewSessions={{}}
            desktopByTabId={{}}
            previewRuntimeTabId={(tabId) => tabId}
            terminalLabelsById={new Map()}
            onActivate={() => undefined}
            onKeepFile={() => undefined}
            onCloseSurface={() => undefined}
            onCloseSelectedSurfaces={() => undefined}
            onOpenInMainView={() => undefined}
            onRenameDevice={() => undefined}
            onCloseOtherSurfaces={() => undefined}
            onCloseSurfacesToRight={() => undefined}
            onCloseAllSurfaces={() => undefined}
            onMoveSurfaces={() => undefined}
            onCopyFilePath={() => undefined}
            onAddBrowser={() => undefined}
            onAddBrowserInProfile={() => undefined}
            onDuplicateBrowser={() => undefined}
            onAddTerminal={() => undefined}
            onAddDiff={() => undefined}
            onAddFiles={() => undefined}
            onAddPullRequest={() => undefined}
            onAddPullRequests={() => undefined}
            onAddDevice={() => undefined}
            browserAvailable={false}
            deviceAvailable={false}
            terminalAvailable={false}
            diffAvailable
            filesAvailable={false}
            pullRequestAvailable={false}
            pullRequestsAvailable={false}
          >
            <div data-testid="inline-diff-panel">Diff surface</div>
          </ChatRightPanel>
        </div>
      );
    }

    await using screen = await render(<TitleBarOwnershipHarness inlineLayoutControls={false} />, {
      container,
    });
    const upstreamTabbar = screen.container.querySelector(
      "[data-right-panel-tabbar]",
    ) as HTMLElement;
    expect(upstreamTabbar.className).toContain("drag-region");
    expect(upstreamTabbar.className).toContain("wco:pr-(--workspace-native-controls-inset)");
    expect(upstreamTabbar.querySelector("span.fixed")).not.toBeNull();

    await screen.rerender(<TitleBarOwnershipHarness inlineLayoutControls />);
    const dockedTabbar = screen.container.querySelector("[data-right-panel-tabbar]") as HTMLElement;
    expect(dockedTabbar.className).not.toContain("drag-region");
    expect(dockedTabbar.className).not.toContain("wco:pr-(--workspace-native-controls-inset)");
    expect(dockedTabbar.querySelector("span.fixed")).toBeNull();
  });
});
