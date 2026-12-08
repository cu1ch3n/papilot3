import "../../testStyles.css";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import { DraftId } from "~/composerDraftStore";
import { render } from "../../../../../apps/web/test/render";
import { createFixtureManuscriptClient } from "../../client/fixtureManuscriptClient";
import { LIBRARY } from "../../layout/panelLayout";
import { PaperWorkspaceLayout } from "./PaperWorkspaceLayout";

function makeTarget(threadId = "thread-paper-1") {
  return {
    kind: "server" as const,
    threadRef: {
      environmentId: EnvironmentId.make("env-test"),
      threadId: ThreadId.make(threadId),
    },
  };
}

function StatefulChatPane(props: { readonly onMount: () => void; readonly testId?: string }) {
  const [draft, setDraft] = useState("");
  const onMountRef = useRef(props.onMount);
  useEffect(() => {
    onMountRef.current();
  }, []);
  return (
    <div data-testid={props.testId ?? "docked-chat"} className="flex flex-1 flex-col gap-2 p-3">
      <textarea
        data-testid="stateful-chat-input"
        aria-label="Chat draft"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
    </div>
  );
}

function LiveShortcutChatPane(props: {
  readonly composerKeys: string[];
  readonly chatFinds: string[];
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");

  useEffect(() => {
    // Mirrors useChatShortcuts.ts window capture listener (type-to-focus + docked chat.find).
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (shouldTypeToFocusComposer(event)) {
        props.composerKeys.push(event.key);
        setText((current) => current + event.key);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        const root = rootRef.current;
        if (root && event.target instanceof Node && root.contains(event.target)) {
          props.chatFinds.push("chat");
          event.preventDefault();
          event.stopPropagation();
        }
      }
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => window.removeEventListener("keydown", onKeyDownCapture, true);
  }, [props.chatFinds, props.composerKeys]);

  return (
    <div
      ref={rootRef}
      data-chat-docked="true"
      data-testid="live-shortcut-chat"
      tabIndex={0}
      className="flex flex-1 flex-col gap-2 p-3"
    >
      <div data-testid="composer-mirror">{text}</div>
      <textarea
        data-testid="composer-editor"
        aria-label="Composer"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    </div>
  );
}

describe("PaperWorkspaceLayout", () => {
  it("supports tool rail keyboard shortcuts, Space hand-hold, Escape reset, and non-skipped undo/redo", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:shortcuts";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Docked chat content</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Sharpen the opening claim"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const pdfBody = screen.container.querySelector("[data-manuscript-pdf-body]") as HTMLElement;
    expect(pdfBody).not.toBeNull();
    expect(pdfBody.getAttribute("data-pdf-tool-active")).toBe("select");

    await userEvent.keyboard("q");
    await expect
      .element(screen.getByRole("button", { name: "Magic pen" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("2");
    expect(screen.getByRole("button", { name: "Magic pen" }).element().textContent).toContain("2");

    await userEvent.keyboard("t");
    await expect
      .element(screen.getByRole("button", { name: "Note" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("m");
    await expect
      .element(screen.getByRole("button", { name: "Region" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("p");
    await expect
      .element(screen.getByRole("button", { name: "Sticky note" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("d");
    await expect
      .element(screen.getByRole("button", { name: "Strike-through" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("h");
    await expect
      .element(screen.getByRole("button", { name: "Hand" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Select" }))
      .toHaveAttribute("aria-pressed", "true");

    // Space hold temporarily switches to hand, and releasing Space restores Select.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }));
    await expect
      .element(screen.getByRole("button", { name: "Hand" }))
      .toHaveAttribute("aria-pressed", "true");
    window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    await expect
      .element(screen.getByRole("button", { name: "Select" }))
      .toHaveAttribute("aria-pressed", "true");

    // Pressing E selects Edit source and opens the Source tab.
    await userEvent.keyboard("e");
    await expect
      .element(screen.getByRole("button", { name: "Edit source" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByRole("tab", { name: "Source" })).toBeVisible();

    // Always wait for the rendered annotation tag before exercising delete -> undo -> redo.
    await expect
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'))
      .not.toBeNull();
    const existingTag = screen.container.querySelector(
      '[data-annotation-tag="fixture-note-1"]',
    ) as HTMLElement;
    await userEvent.click(existingTag);
    await userEvent.click(screen.getByRole("button", { name: "Delete note" }));
    await expect.poll(() => client.listAnnotations("project-paper-1").length).toBe(0);

    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    scrollHost.focus();
    scrollHost.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true }),
    );
    await expect.poll(() => client.listAnnotations("project-paper-1").length).toBe(1);

    scrollHost.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    await expect.poll(() => client.listAnnotations("project-paper-1").length).toBe(0);
  });

  it("scopes undo history per project so undoing in project B never mutates project A", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:undo-scope";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    const renderForProject = (projectId: string) => (
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make(projectId)}
        threadTitle="Project switch"
        client={client}
        storageKey={storageKey}
      />
    );

    await using screen = await render(renderForProject("project-B"), { container });
    await expect
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'))
      .not.toBeNull();

    // Delete fixture-note-1 in project B (records undo entry for project B).
    await userEvent.click(
      screen.container.querySelector('[data-annotation-tag="fixture-note-1"]') as HTMLElement,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete note" }));
    await expect.poll(() => client.listAnnotations("project-B").length).toBe(0);

    // Switch to project A and delete fixture-note-1 there too.
    await screen.rerender(renderForProject("project-A"));
    await expect
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'))
      .not.toBeNull();
    await userEvent.click(
      screen.container.querySelector('[data-annotation-tag="fixture-note-1"]') as HTMLElement,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete note" }));
    await expect.poll(() => client.listAnnotations("project-A").length).toBe(0);

    // Return to project B and undo: project B restores its note while project A stays untouched (0).
    await screen.rerender(renderForProject("project-B"));
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    scrollHost.focus();
    scrollHost.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true }),
    );
    await expect.poll(() => client.listAnnotations("project-B").length).toBe(1);
    expect(client.listAnnotations("project-A")).toHaveLength(0);
  });

  it("keeps PDF tool keys out of a live chat composer and routes Ctrl+F to the focused surface", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:shortcuts-live-chat";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";
    const composerKeys: string[] = [];
    const chatFinds: string[] = [];

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<LiveShortcutChatPane composerKeys={composerKeys} chatFinds={chatFinds} />}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Live composer test"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    scrollHost.focus();

    // Pressing 'q' while PDF is focused selects Magic pen without leaking into the live composer.
    await userEvent.keyboard("q");
    await expect
      .element(screen.getByRole("button", { name: "Magic pen" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(composerKeys).toEqual([]);
    expect(screen.getByTestId("composer-mirror").element().textContent).toBe("");

    // Ctrl+F while PDF is focused opens PDF find and does NOT trigger chat find.
    scrollHost.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).not.toBeNull();
    expect(chatFinds).toEqual([]);

    // Close PDF find, then verify IME composing and defaultPrevented Ctrl+F are ignored.
    await userEvent.click(screen.getByRole("button", { name: "Close search" }));
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();

    scrollHost.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        code: "KeyF",
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
      }),
    );
    const prevented = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    prevented.preventDefault();
    scrollHost.dispatchEvent(prevented);
    expect(screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();

    // Focus the docked chat pane: Ctrl+F routes to chat find and 'q' goes to composer, not PDF tool.
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Select" }))
      .toHaveAttribute("aria-pressed", "true");
    const chatPane = screen.getByTestId("live-shortcut-chat").element() as HTMLElement;
    chatPane.focus();
    chatPane.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    expect(chatFinds).toEqual(["chat"]);
    expect(screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();

    await userEvent.keyboard("q");
    expect(composerKeys).toEqual(["q"]);
    await expect
      .element(screen.getByRole("button", { name: "Select" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("docks a stateful chat without remounting, preserves zoom on dock resize, and restores floated Library on reload", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:docking-stateful";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";
    let mountCount = 0;

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={
          <StatefulChatPane
            onMount={() => {
              mountCount += 1;
            }}
          />
        }
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Sharpen the opening claim"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const initialGroup = () => screen.container.querySelector("[data-group]") as HTMLElement | null;
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("right");
    const chatNodeBefore = screen.getByTestId("docked-chat").element();
    const input = screen.getByTestId("stateful-chat-input").element() as HTMLTextAreaElement;
    await userEvent.click(input);
    await userEvent.type(input, "Keep my unsent draft");
    expect(input.value).toBe("Keep my unsent draft");
    expect(mountCount).toBe(1);

    // Wait for PDF zoom controls to mount and pick an explicit zoom (Zoom in from Fit width).
    await expect
      .poll(() => screen.container.querySelector("[data-pdf-page-controls]"))
      .not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    const zoomTrigger = screen.getByRole("combobox", { name: "Zoom" }).element();
    const explicitZoomText = zoomTrigger.textContent?.trim();
    expect(explicitZoomText).toMatch(/%$/);

    const openPositionMenu = async () => {
      const trigger = screen.container.querySelector(
        'button[aria-label^="Panel position:"]',
      ) as HTMLElement;
      expect(trigger).not.toBeNull();
      await userEvent.click(trigger);
    };

    // Move across bottom, left, float, fill, hide, show, reset — chat must keep identity and state, zoom must stay explicit.
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Dock at the bottom" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("bottom");
    expect(zoomTrigger.textContent?.trim()).toBe(explicitZoomText);

    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Dock on the left" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("left");

    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Float over the page" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("float");
    expect(screen.container.querySelector("[data-float-group]")).not.toBeNull();

    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Fill the window" }));
    await expect.poll(() => initialGroup()?.dataset.filled).toBe("true");
    await expect.element(screen.getByRole("button", { name: "Show PDF" })).toBeVisible();

    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Hide panels" }));
    await expect
      .poll(() =>
        screen.container.querySelector(".papilot-panel-layout")?.getAttribute("data-hidden"),
      )
      .toBe("true");

    await userEvent.click(screen.getByRole("button", { name: "Show panels" }));
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Reset panel layout" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("right");

    // Verify same DOM node, single mount, retained draft value, and preserved explicit zoom.
    expect(screen.getByTestId("docked-chat").element()).toBe(chatNodeBefore);
    expect(mountCount).toBe(1);
    expect((screen.getByTestId("stateful-chat-input").element() as HTMLTextAreaElement).value).toBe(
      "Keep my unsent draft",
    );
    expect(zoomTrigger.textContent?.trim()).toBe(explicitZoomText);
  });

  it("restores a saved floated Library group on reload", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:reload-float-library";
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        groups: [
          {
            id: "g1",
            dock: "right",
            tabs: ["new", "chat:thread-paper-1"],
            selected: "chat:thread-paper-1",
          },
          {
            id: "g2",
            dock: "float",
            tabs: [LIBRARY],
            selected: LIBRARY,
            float: { x: 80, y: 80, width: 340, height: 360 },
          },
        ],
        sizes: {},
        hidden: false,
      }),
    );
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Reload test"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect.poll(() => screen.container.querySelector("[data-float-group]")).not.toBeNull();
    await expect.element(screen.getByRole("tab", { name: "Library" })).toBeVisible();
    await expect.element(screen.getByText("Literature library")).toBeVisible();
  });

  it("preserves the mounted chat instance across draft-to-server thread promotion", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:draft-promote";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";
    let mountCount = 0;

    const draftTarget = {
      kind: "draft" as const,
      draftId: DraftId.make("draft-promote-1"),
    };
    const serverTarget = makeTarget("thread-promoted-99");
    const handoffKey = "draft-promote-1";

    const chatEl = (
      <StatefulChatPane
        onMount={() => {
          mountCount += 1;
        }}
      />
    );

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={chatEl}
        target={draftTarget}
        chatInstanceKey={handoffKey}
        projectId={ProjectId.make("project-paper-1")}
        threadTitle={null}
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const chatNodeBefore = screen.getByTestId("docked-chat").element();
    const input = screen.getByTestId("stateful-chat-input").element() as HTMLTextAreaElement;
    await userEvent.click(input);
    await userEvent.type(input, "Promote without remount");
    expect(mountCount).toBe(1);

    await screen.rerender(
      <PaperWorkspaceLayout
        chat={chatEl}
        target={serverTarget}
        chatInstanceKey={handoffKey}
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Promoted paper thread"
        client={client}
        storageKey={storageKey}
      />,
    );

    expect(mountCount).toBe(1);
    expect(screen.getByTestId("docked-chat").element()).toBe(chatNodeBefore);
    expect((screen.getByTestId("stateful-chat-input").element() as HTMLTextAreaElement).value).toBe(
      "Promote without remount",
    );
  });

  it("lands on the target page when jumping from Changes mode via outline or problems", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:jump-from-changes";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Changes jump test"
        client={client}
        storageKey={storageKey}
        initialMode="changes"
      />,
      { container },
    );

    expect(screen.container.querySelector("[data-manuscript-changes-view]")).not.toBeNull();

    // Jump to a page-2 section from the Contents menu while in Changes mode.
    await userEvent.click(screen.getByRole("button", { name: "Contents" }));
    await userEvent.click(page.getByRole("menuitem", { name: /2 A note has a precise address/i }));

    await expect
      .poll(() => {
        const input = screen.container.querySelector(
          'input[aria-label="Page number"]',
        ) as HTMLInputElement | null;
        return input?.value;
      })
      .toBe("2");
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    expect(scrollHost.scrollTop).toBeGreaterThan(200);

    // Return to Changes mode and jump to a page-2 compile problem.
    await userEvent.click(screen.getByRole("button", { name: "Changes" }));
    expect(screen.container.querySelector("[data-manuscript-changes-view]")).not.toBeNull();
    const problemsTrigger = screen.container.querySelector(
      'button[aria-label^="Compilation warning"]',
    ) as HTMLElement;
    expect(problemsTrigger).not.toBeNull();
    await userEvent.click(problemsTrigger);
    await userEvent.click(page.getByRole("button", { name: /Overfull \\hbox/i }));
    await expect
      .poll(() => {
        const input = screen.container.querySelector(
          'input[aria-label="Page number"]',
        ) as HTMLInputElement | null;
        return input?.value;
      })
      .toBe("2");
  });

  it("exposes accessible PDF/Changes names and supports switching panel tabs on phone viewports", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:phone";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "390px";
    container.style.height = "844px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Docked chat content</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Sharpen the opening claim"
        client={client}
        storageKey={storageKey}
        initialOpenPanels={["source"]}
      />,
      { container },
    );

    // Accessible names on the topbar PDF and Changes mode buttons below sm.
    const pdfModeBtn = screen.container.querySelector(
      '[data-manuscript-topbar] [data-mode-switch="pdf"]',
    ) as HTMLElement;
    const changesModeBtn = screen.container.querySelector(
      '[data-manuscript-topbar] [data-mode-switch="changes"]',
    ) as HTMLElement;
    expect(pdfModeBtn).not.toBeNull();
    expect(changesModeBtn).not.toBeNull();
    await expect.element(screen.getByRole("button", { name: "Changes" })).toBeVisible();
    expect(screen.getByRole("button", { name: "PDF" }).all().length).toBeGreaterThanOrEqual(2);

    const rail = screen.container.querySelector(".papilot-pdf-rail") as HTMLElement;
    expect(rail).not.toBeNull();
    expect(rail.getAttribute("aria-orientation")).toBe("horizontal");
    expect(rail.getAttribute("data-collapsed")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Collapse marking tools" }));
    expect(rail.getAttribute("data-collapsed")).toBe("true");

    // Switch to the Chat/panels surface and switch tabs freely between Chat and Source.
    await userEvent.click(screen.getByRole("button", { name: "Chat" }));
    await expect.element(screen.getByTestId("docked-chat")).toBeVisible();

    const sourceTab = screen.getByRole("tab", { name: "Source" });
    await userEvent.click(sourceTab);
    await expect.element(sourceTab).toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByText("LaTeX source editor")).toBeVisible();

    const chatTabBtn = screen.getByRole("tab", { name: "Sharpen the opening claim" });
    await userEvent.click(chatTabBtn);
    await expect.element(chatTabBtn).toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByTestId("docked-chat")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "PDF" }).first());
    expect(
      screen.container
        .querySelector("[data-papilot-workspace]")
        ?.getAttribute("data-mobile-surface"),
    ).toBe("pdf");
  });
});
