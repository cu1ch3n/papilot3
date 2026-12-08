import {
  EnvironmentId,
  type KeybindingCommand,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { ChatComposerHandle } from "./ChatComposer";
import { ChatRightPanel } from "./ChatRightPanel";
import { RightPanelMaximizeControl } from "./PanelLayoutControls";
import { useChatShortcuts } from "./useChatShortcuts";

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

  it("yields aria-keyshortcuts tool keys and unfocused Ctrl+F from useChatShortcuts when docked beside a sibling surface", async () => {
    const composerKeys: string[] = [];
    const siblingKeys: string[] = [];
    const finds: string[] = [];

    function DockedSiblingShortcutHarness() {
      const chatRootRef = useRef<HTMLDivElement>(null);
      useChatShortcuts({
        enabled: true,
        keybindings: [makeCtrlKeybinding("f", "chat.find")],
        scriptKeybindings: [],
        getShortcutContext: () => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
          modelPickerOpen: false,
        }),
        threadFindActive: false,
        composerRef: {
          current: {
            insertTextAtEnd: (key: string) => {
              composerKeys.push(key);
              return true;
            },
            isModelPickerOpen: () => false,
          } as Partial<ChatComposerHandle> as ChatComposerHandle,
        },
        branchToolbarRef: { current: null },
        closeThreadFind: () => undefined,
        commands: {
          "chat.find": ({ event }) => {
            const root = chatRootRef.current;
            if (root && (!(event.target instanceof Node) || !root.contains(event.target))) {
              return false;
            }
            finds.push("chat");
          },
        },
        fallback: () => undefined,
      });

      return (
        <div className="flex">
          <section
            aria-keyshortcuts="V T Q M P D E H Space 0 1 2 3 4 5 6 7 8 9"
            onKeyDown={(event) => {
              if (event.ctrlKey && event.key.toLowerCase() === "f") {
                finds.push("pdf");
                event.preventDefault();
                return;
              }
              if (event.key.toLowerCase() === "q") {
                siblingKeys.push(event.key);
                event.preventDefault();
              }
            }}
          >
            <div data-testid="sibling-pdf" tabIndex={0}>
              PDF surface
            </div>
          </section>
          <div ref={chatRootRef} data-chat-docked="true" data-testid="docked-chat" tabIndex={0}>
            Docked chat
          </div>
        </div>
      );
    }

    await using screen = await render(<DockedSiblingShortcutHarness />);

    const pdf = screen.getByTestId("sibling-pdf").element() as HTMLElement;
    pdf.focus();
    await userEvent.keyboard("q");
    expect(composerKeys).toEqual([]);
    expect(siblingKeys).toEqual(["q"]);

    pdf.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    expect(finds).toEqual(["pdf"]);

    const chat = screen.getByTestId("docked-chat").element() as HTMLElement;
    chat.focus();
    chat.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    expect(finds).toEqual(["pdf", "chat"]);

    await userEvent.keyboard("q");
    expect(composerKeys).toEqual(["q"]);
  });
});
