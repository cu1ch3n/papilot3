import "../../testStyles.css";

import { PapilotRpcError } from "@papilot/contracts";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { RpcClientError } from "effect/rpc";
import { use, useEffect, useMemo, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    supportsCdpTouch: () => Promise<boolean>;
    dispatchTouch: (
      type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
      touchPoints: ReadonlyArray<{ readonly id: number; readonly x: number; readonly y: number }>,
    ) => Promise<boolean>;
  }
}
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import {
  pasteTextToFocusComposer,
  shouldTypeToFocusComposer,
} from "~/components/chat/composerFocusRedirect";
import { DraftId } from "~/composerDraftStore";
import { useThreadLayout } from "~/extensions/threadLayout";
import { act, fakeTimers, render } from "../../../../../apps/web/test/render";
import { createFixtureManuscriptClient } from "../../client/fixtureManuscriptClient";
import {
  setManuscriptClient,
  type ManuscriptBuildState,
  type ManuscriptClient,
} from "../../client/manuscriptClient";
import { resetPaperThreadModeForTests, setPaperDetection } from "../../client/paperThreadMode";
import { decidePaper } from "../../client/rpcManuscriptClient";
import { createPaperThreadLayoutRenderer } from "../../index";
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

function StatefulChatPane(props: {
  readonly onMount: () => void;
  readonly onUnmount?: () => void;
  readonly testId?: string;
}) {
  const [draft, setDraft] = useState("");
  const onMountRef = useRef(props.onMount);
  const onUnmountRef = useRef(props.onUnmount);
  useEffect(() => {
    onMountRef.current();
    return () => {
      onUnmountRef.current?.();
    };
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

function makeLinesPdfBytes(
  lines: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly text: string;
    readonly size?: number;
  }>,
): ArrayBuffer {
  const stream = lines
    .map(({ x, y, text, size = 18 }) => {
      const escaped = text.replace(/([\\()])/g, "\\$1");
      return `BT /F1 ${size} Tf ${x} ${y} Td (${escaped}) Tj ET\n`;
    })
    .join("");
  const parts = [
    "%PDF-1.4\n",
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  const offsets: number[] = [];
  let body = parts[0]!;
  for (let i = 1; i < parts.length; i += 1) {
    offsets.push(body.length);
    body += parts[i]!;
  }
  const xrefStart = body.length;
  let xref = `xref\n0 ${parts.length}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  const pdf = `${body}${xref}trailer\n<< /Size ${parts.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf).buffer;
}

function makeSingleRunPdfBytes(lineText: string): ArrayBuffer {
  return makeLinesPdfBytes([{ x: 72, y: 720, text: lineText }]);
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
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'), {
        timeout: 10_000,
      })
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
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'), {
        timeout: 10_000,
      })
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
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'), {
        timeout: 10_000,
      })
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

  it("ignores IME-composing, defaultPrevented, and editable-target Ctrl+F in PDF find", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:pdf-find-guards";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={
          <div data-chat-docked="true" data-testid="docked-chat" tabIndex={0}>
            <textarea aria-label="Chat input" />
          </div>
        }
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="PDF find guards"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    scrollHost.focus();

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

    const chatInput = screen.getByRole("textbox", { name: "Chat input" }).element() as HTMLElement;
    chatInput.focus();
    chatInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    expect(screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();

    scrollHost.focus();
    scrollHost.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).not.toBeNull();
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
      .poll(
        () => {
          const input = screen.container.querySelector(
            'input[aria-label="Page number"]',
          ) as HTMLInputElement | null;
          return input?.value;
        },
        { timeout: 10_000 },
      )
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
      .poll(
        () => {
          const input = screen.container.querySelector(
            'input[aria-label="Page number"]',
          ) as HTMLInputElement | null;
          return input?.value;
        },
        { timeout: 10_000 },
      )
      .toBe("2");
  });

  it("exposes accessible PDF/Changes names and supports switching panel tabs on phone viewports", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:phone";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const compile = vi.spyOn(client, "compile");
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
    expect(compile).toHaveBeenCalledTimes(1);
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
    expect(compile).toHaveBeenCalledTimes(1);

    // Coming back to the PDF asks for a build, so edits made meanwhile show up.
    await userEvent.click(screen.getByRole("button", { name: "PDF" }).first());
    expect(
      screen.container
        .querySelector("[data-papilot-workspace]")
        ?.getAttribute("data-mobile-surface"),
    ).toBe("pdf");
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it("scopes viewer annotation drafts and edit state to client and project so open notes cannot cross projects", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:annotation-scope";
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
        threadTitle="Annotation scope test"
        client={client}
        storageKey={storageKey}
      />
    );

    await using screen = await render(renderForProject("project-A"), { container });
    await expect.poll(() => screen.container.querySelector('[data-pdf-page="1"]')).not.toBeNull();

    // Activate Sticky note tool and click on page 1 to open a new-note draft in project A.
    await userEvent.click(screen.getByRole("button", { name: "Sticky note" }));
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    expect(overlay).not.toBeNull();
    const box = overlay.getBoundingClientRect();
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: box.left + box.width * 0.4,
        clientY: box.top + box.height * 0.4,
        bubbles: true,
      }),
    );

    const draftInput = screen.getByRole("textbox", { name: "Note instruction" });
    await expect.element(draftInput).toBeVisible();
    await userEvent.type(draftInput, "Draft created in project A");

    const projectBCountBefore = client.listAnnotations("project-B").length;

    // Switch to project B with the workspace still mounted: project A's open draft must close
    // immediately so it can never be submitted into project B.
    await screen.rerender(renderForProject("project-B"));
    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();
    expect(client.listAnnotations("project-B").length).toBe(projectBCountBefore);

    // Also verify an open edit-note dialog in project B closes when switching back to project A.
    await expect
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'), {
        timeout: 10_000,
      })
      .not.toBeNull();
    await userEvent.click(
      screen.container.querySelector('[data-annotation-tag="fixture-note-1"]') as HTMLElement,
    );
    await expect.element(screen.getByRole("dialog", { name: "Edit annotation" })).toBeVisible();

    await screen.rerender(renderForProject("project-A"));
    expect(
      screen.container.querySelector('[role="dialog"][aria-label="Edit annotation"]'),
    ).toBeNull();
  });

  it("stands down window shortcuts when mounted inside BackgroundThreadContext", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:background-thread";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    const renderWithBackground = (background: boolean) => (
      <div className="flex h-full w-full flex-col">
        <button type="button" data-testid="settings-control">
          Settings control
        </button>
        <div className="min-h-0 flex-1" inert={background}>
          <BackgroundThreadContext value={background}>
            <PaperWorkspaceLayout
              chat={<div data-testid="docked-chat">Chat</div>}
              target={makeTarget()}
              chatInstanceKey="thread-paper-1"
              projectId={ProjectId.make("project-bg-1")}
              threadTitle="Background shortcut test"
              client={client}
              storageKey={storageKey}
            />
          </BackgroundThreadContext>
        </div>
      </div>
    );

    await using screen = await render(renderWithBackground(false), { container });
    await expect
      .poll(() => screen.container.querySelector('[data-annotation-tag="fixture-note-1"]'), {
        timeout: 10_000,
      })
      .not.toBeNull();

    // Populate the undo stack while foreground.
    await userEvent.click(
      screen.container.querySelector('[data-annotation-tag="fixture-note-1"]') as HTMLElement,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete note" }));
    await expect.poll(() => client.listAnnotations("project-bg-1").length).toBe(0);

    // Move the thread to the background (as under Settings or Usage).
    await screen.rerender(renderWithBackground(true));

    const settingsBtn = screen.getByTestId("settings-control").element() as HTMLElement;
    settingsBtn.focus();
    settingsBtn.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true }),
    );
    settingsBtn.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true }),
    );
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "q", code: "KeyQ", bubbles: true }),
    );

    expect(client.listAnnotations("project-bg-1")).toHaveLength(0);
    expect(screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();
    expect(
      screen.container.querySelector('[aria-label="Magic pen"]')?.getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("mounts the chat component only once on cold load while the lazy workspace resolves", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:cold-load-once";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    let resolveChunk!: (mod: { readonly default: typeof PaperWorkspaceLayout }) => void;
    const chunkPromise = new Promise<{ readonly default: typeof PaperWorkspaceLayout }>(
      (resolve) => {
        resolveChunk = resolve;
      },
    );
    const renderLayout = createPaperThreadLayoutRenderer(() => chunkPromise);
    let mountCount = 0;
    let unmountCount = 0;

    function LazyHostWrapper() {
      return renderLayout({
        chat: (
          <StatefulChatPane
            onMount={() => {
              mountCount += 1;
            }}
            onUnmount={() => {
              unmountCount += 1;
            }}
          />
        ),
        target: makeTarget(),
        projectId: ProjectId.make("project-cold-1"),
        threadTitle: "Cold load test",
        chatInstanceKey: "thread-cold-1",
      });
    }

    // Bind fixture client for the lazily-resolved PaperWorkspaceLayout via wrapped default export.
    await using screen = await render(<LazyHostWrapper />, { container });

    // While the chunk is pending, the non-interactive loading shell renders and chat has 0 mounts.
    await expect
      .poll(() => screen.container.querySelector('[data-papilot-workspace-loading="true"]'))
      .not.toBeNull();
    expect(mountCount).toBe(0);
    expect(unmountCount).toBe(0);

    resolveChunk({
      default: (layoutProps) => (
        <PaperWorkspaceLayout {...layoutProps} client={client} storageKey={storageKey} />
      ),
    });

    await expect
      .poll(() => screen.container.querySelector("[data-papilot-manuscript-workspace]"))
      .not.toBeNull();
    await expect.element(screen.getByTestId("docked-chat")).toBeVisible();
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
  });

  it("serializes undo/redo and keeps history intact when delete returns false or restore rejects", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:undo-failure";
    window.localStorage.removeItem(storageKey);
    const baseClient = createFixtureManuscriptClient({ compileDelayMs: 0 });
    let failDelete = false;
    let rejectRestore = false;
    let deleteAttempts = 0;
    let restoreAttempts = 0;

    const flakyClient: ManuscriptClient = {
      ...baseClient,
      deleteAnnotation: async (projectId, id) => {
        deleteAttempts += 1;
        if (failDelete) return false;
        return baseClient.deleteAnnotation(projectId, id);
      },
      restoreAnnotation: async (projectId, annotation) => {
        restoreAttempts += 1;
        if (rejectRestore) throw new Error("Restore failed");
        return baseClient.restoreAnnotation(projectId, annotation);
      },
    };

    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-flaky-1")}
        threadTitle="Flaky undo/redo test"
        client={flakyClient}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect.poll(() => screen.container.querySelector('[data-pdf-page="1"]')).not.toBeNull();

    // Create a second note via Sticky note so undo will call deleteAnnotation.
    await userEvent.click(screen.getByRole("button", { name: "Sticky note" }));
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const box = overlay.getBoundingClientRect();
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: box.left + box.width * 0.5,
        clientY: box.top + box.height * 0.5,
        bubbles: true,
      }),
    );
    await userEvent.type(screen.getByRole("textbox", { name: "Note instruction" }), "Created note");
    await userEvent.click(screen.getByRole("button", { name: "Add note" }));
    await expect.poll(() => baseClient.listAnnotations("project-flaky-1").length).toBe(2);

    const undoBtn = screen.getByRole("button", { name: "Undo" });
    const redoBtn = screen.getByRole("button", { name: "Redo" });
    await expect.element(undoBtn).toBeEnabled();
    await expect.element(redoBtn).toBeDisabled();

    // Undo fails because deleteAnnotation returns false: history must NOT advance.
    failDelete = true;
    await userEvent.click(undoBtn);
    await expect.poll(() => deleteAttempts).toBe(1);
    await expect.element(undoBtn).toBeEnabled();
    await expect.element(redoBtn).toBeDisabled();
    expect(baseClient.listAnnotations("project-flaky-1")).toHaveLength(2);

    // Retry undo with delete succeeding: history advances and redo becomes enabled.
    failDelete = false;
    await userEvent.click(undoBtn);
    await expect.poll(() => baseClient.listAnnotations("project-flaky-1").length).toBe(1);
    await expect.element(undoBtn).toBeDisabled();
    await expect.element(redoBtn).toBeEnabled();

    // Redo fails because restoreAnnotation rejects: history must NOT advance.
    rejectRestore = true;
    await userEvent.click(redoBtn);
    await expect.poll(() => restoreAttempts).toBe(1);
    await expect.element(redoBtn).toBeEnabled();
    await expect.element(undoBtn).toBeDisabled();
    expect(baseClient.listAnnotations("project-flaky-1")).toHaveLength(1);

    // Retry redo with restore succeeding: annotation returns and history advances.
    rejectRestore = false;
    await userEvent.click(redoBtn);
    await expect.poll(() => baseClient.listAnnotations("project-flaky-1").length).toBe(2);
    await expect.element(undoBtn).toBeEnabled();
    await expect.element(redoBtn).toBeDisabled();
  });

  it("gates mounted chat typing and paste behind BackgroundThreadContext when dock is hidden or another tab is active", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:hidden-chat-input";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";
    const received: string[] = [];

    function BackgroundAwareChatStub() {
      const backgroundThread = use(BackgroundThreadContext);

      useEffect(() => {
        if (backgroundThread) return;
        const onKeyDown = (event: KeyboardEvent) => {
          if (shouldTypeToFocusComposer(event)) {
            received.push(`key:${event.key}`);
            event.preventDefault();
            event.stopPropagation();
          }
        };
        const onPaste = (event: ClipboardEvent) => {
          const text = pasteTextToFocusComposer(event);
          if (text !== null) {
            received.push(`paste:${text}`);
            event.preventDefault();
            event.stopPropagation();
          }
        };
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("paste", onPaste, true);
        return () => {
          window.removeEventListener("keydown", onKeyDown, true);
          window.removeEventListener("paste", onPaste, true);
        };
      }, [backgroundThread]);

      return (
        <div
          data-testid="docked-chat"
          data-background-thread={String(backgroundThread)}
          data-chat-docked="true"
        >
          Docked chat
        </div>
      );
    }

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<BackgroundAwareChatStub />}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-hidden-chat")}
        threadTitle="Hidden chat input guard"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const chatEl = () =>
      document.querySelector('[data-testid="docked-chat"]') as HTMLElement | null;
    await expect.poll(() => chatEl()?.dataset.backgroundThread).toBe("false");

    // Hide the dock: BackgroundThreadContext must become true and drop stray typing + paste.
    await userEvent.click(
      screen.container.querySelector('button[aria-label^="Panel position:"]') as HTMLElement,
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Hide panels" }));
    await expect.poll(() => chatEl()?.dataset.backgroundThread).toBe("true");

    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard("a");
    const hiddenPaste = new DataTransfer();
    hiddenPaste.setData("text/plain", "secret-when-hidden");
    window.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: hiddenPaste, bubbles: true, cancelable: true }),
    );
    expect(received).toEqual([]);

    // Show panels and switch to the New task tab: chat stays mounted but hidden -> still gated.
    await userEvent.click(screen.getByRole("button", { name: "Show panels" }));
    await expect.poll(() => chatEl()?.dataset.backgroundThread).toBe("false");
    await userEvent.click(screen.getByRole("tab", { name: "New task" }));
    await expect.poll(() => chatEl()?.dataset.backgroundThread).toBe("true");

    await userEvent.keyboard("b");
    const tabHiddenPaste = new DataTransfer();
    tabHiddenPaste.setData("text/plain", "secret-other-tab");
    window.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: tabHiddenPaste,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(received).toEqual([]);

    // Switch back to the Chat tab: input and paste work again.
    await userEvent.click(screen.getByRole("tab", { name: "Hidden chat input guard" }));
    await expect.poll(() => chatEl()?.dataset.backgroundThread).toBe("false");
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard("c");
    const visiblePaste = new DataTransfer();
    visiblePaste.setData("text/plain", "visible-paste");
    window.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: visiblePaste, bubbles: true, cancelable: true }),
    );
    expect(received).toEqual(["key:c", "paste:visible-paste"]);
  });

  it("clears and reloads PDF bytes when switching clients with the same projectId and buildKey", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:client-switch-pdf";
    window.localStorage.removeItem(storageKey);

    const clientA = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const realBytes = await clientA.loadPdfBytes("project-same", "fixture-v1");

    let resolveClientB!: (bytes: ArrayBuffer) => void;
    const clientBPdfPromise = new Promise<ArrayBuffer>((resolve) => {
      resolveClientB = resolve;
    });
    const clientB = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: () => clientBPdfPromise,
    });

    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    const renderWithClient = (activeClient: ManuscriptClient) => (
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-same")}
        threadTitle="Client switch PDF test"
        client={activeClient}
        storageKey={storageKey}
      />
    );

    await using screen = await render(renderWithClient(clientA), { container });
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();

    // Switch to clientB (same projectId & buildKey): clientA's PDF must disappear immediately
    // and Export PDF must NOT export clientA's stale bytes while clientB is loading.
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL");
    try {
      await screen.rerender(renderWithClient(clientB));
      await expect.element(screen.getByText("Opening the PDF…")).toBeVisible();
      expect(screen.container.querySelector('[data-pdf-page="1"]')).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Export PDF" }));
      expect(createObjectUrlSpy).not.toHaveBeenCalled();

      // Once clientB resolves, clientB's PDF renders and becomes exportable.
      resolveClientB(realBytes.slice(0));
      await expect
        .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
        .not.toBeNull();
    } finally {
      createObjectUrlSpy.mockRestore();
    }
  });

  it("waits for the first PDF without fetching, and shows a failed first build's error instead", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:first-build";
    window.localStorage.removeItem(storageKey);
    const projectId = ProjectId.make("project-first-build");
    const baseClient = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const notBuilt: ManuscriptBuildState = {
      ...baseClient.getBuildState(projectId),
      status: "building",
      buildKey: null,
    };
    let current: ManuscriptBuildState | null = notBuilt;
    const listeners = new Set<(state: ManuscriptBuildState) => void>();
    const publish = (next: ManuscriptBuildState | null) => {
      current = next;
      for (const listener of listeners) listener(next ?? baseClient.getBuildState(projectId));
    };
    const requestedKeys: Array<string | null | undefined> = [];
    const firstBuildClient: ManuscriptClient = {
      ...baseClient,
      getBuildState: (id) => current ?? baseClient.getBuildState(id),
      subscribeBuildState: (_id, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      loadPdfBytes: async (id, buildKey) => {
        requestedKeys.push(buildKey);
        if (!buildKey) throw new Error("No PDF has been built yet.");
        return baseClient.loadPdfBytes(id, buildKey);
      },
    };

    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";
    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={projectId}
        threadTitle="First build test"
        client={firstBuildClient}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect.element(screen.getByText("Opening the PDF…")).toBeVisible();
    expect(requestedKeys).toEqual([]);

    publish({ ...notBuilt, status: "failed", error: "Undefined control sequence \\foo." });
    await expect.element(screen.getByText("Undefined control sequence \\foo.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Opening the PDF…");
    expect(requestedKeys).toEqual([]);

    publish(null);
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();
    expect(requestedKeys).toEqual([baseClient.getBuildState(projectId).buildKey]);
  });

  it("preserves edits made to a created note across undo and redo", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:redo-edited-note";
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
        projectId={ProjectId.make("project-edit-redo")}
        threadTitle="Edit then undo/redo"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();

    // 1. Create a new note with initial text.
    await userEvent.click(screen.getByRole("button", { name: "Sticky note" }));
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const box = overlay.getBoundingClientRect();
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        clientX: box.left + box.width * 0.5,
        clientY: box.top + box.height * 0.5,
        bubbles: true,
      }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "Note instruction" }),
      "Original note",
    );
    await userEvent.click(screen.getByRole("button", { name: "Add note" }));
    await expect.poll(() => client.listAnnotations("project-edit-redo").length).toBe(2);
    const createdNote = client.listAnnotations("project-edit-redo")[1]!;

    // 2. Edit the created note.
    await userEvent.click(screen.getByRole("button", { name: "Select" }));
    await expect
      .poll(() => screen.container.querySelector(`[data-annotation-tag="${createdNote.id}"]`))
      .not.toBeNull();
    await userEvent.click(
      screen.container.querySelector(`[data-annotation-tag="${createdNote.id}"]`) as HTMLElement,
    );
    const editBox = screen.getByRole("textbox", { name: "Edit note instruction" });
    await userEvent.clear(editBox);
    await userEvent.type(editBox, "Edited note text");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await expect
      .poll(
        () =>
          client.listAnnotations("project-edit-redo").find((item) => item.id === createdNote.id)
            ?.comment,
      )
      .toBe("Edited note text");

    // 3. Undo (deletes note), then Redo: must restore the edited comment, NOT the original.
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await expect.poll(() => client.listAnnotations("project-edit-redo").length).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "Redo" }));
    await expect.poll(() => client.listAnnotations("project-edit-redo").length).toBe(2);
    const restored = client
      .listAnnotations("project-edit-redo")
      .find((item) => item.id === createdNote.id);
    expect(restored?.comment).toBe("Edited note text");
  });

  it("restores PDF shortcut ownership after maximizing a panel and narrowing below 768px", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:narrow-after-fill";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-narrow-fill")}
        threadTitle="Narrow after fill"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    // Fill the window on desktop: PDF is covered and relinquishes active surface shortcuts.
    await userEvent.click(
      screen.container.querySelector('button[aria-label^="Panel position:"]') as HTMLElement,
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Fill the window" }));
    const manuscript = () =>
      screen.container.querySelector("[data-papilot-manuscript-workspace]") as HTMLElement;
    await expect
      .poll(() => manuscript().getAttribute("data-active-surface-keyshortcuts"))
      .toBeNull();

    // Narrow below 768px (720x800 intermediate split): PDF is visible again and must own shortcuts.
    await page.viewport(720, 800);
    await expect
      .poll(() => manuscript().getAttribute("data-active-surface-keyshortcuts"))
      .not.toBeNull();

    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard("q");
    await expect
      .element(screen.getByRole("button", { name: "Magic pen" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("counts and steps through every PDF Find occurrence rather than once per page", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-occurrences";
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
        projectId={ProjectId.make("project-find-occ")}
        threadTitle="PDF find occurrences"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    const findInput = screen.getByRole("textbox", { name: "Search the PDF" });
    await userEvent.type(findInput, "the");

    const countEl = () => screen.container.querySelector("[data-pdf-find-count]") as HTMLElement;
    // The 2-page fixture PDF has many more than 2 occurrences of "the".
    await expect
      .poll(() => {
        const match = /^1 of (\d+)$/.exec(countEl().textContent?.trim() ?? "");
        return match ? Number(match[1]) : 0;
      })
      .toBeGreaterThan(2);

    await expect
      .poll(() =>
        screen.container.querySelector('[data-pdf-find-current="true"][data-pdf-find-hit="0"]'),
      )
      .not.toBeNull();
    const firstActiveBox = screen.container
      .querySelector('[data-pdf-find-current="true"][data-pdf-find-hit="0"]')
      ?.getBoundingClientRect();
    expect(firstActiveBox).toBeDefined();

    await userEvent.click(screen.getByRole("button", { name: "Next match" }));
    await expect.poll(() => countEl().textContent?.trim().startsWith("2 of ")).toBe(true);
    await expect
      .poll(() =>
        screen.container.querySelector('[data-pdf-find-current="true"][data-pdf-find-hit="1"]'),
      )
      .not.toBeNull();
  });

  it("highlights two Find hits inside a single text span as distinct sub-span ranges", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-two-in-one-span";
    window.localStorage.removeItem(storageKey);
    const singleRunBytes = makeSingleRunPdfBytes("the proof uses the bound");
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => singleRunBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-two-hits-one-span")}
        threadTitle="Two hits in one span"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    // Confirm the PDF line actually renders in a single span containing both "the" occurrences.
    const textSpans = Array.from(
      screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span'),
    );
    const fullSpan = textSpans.find((el) =>
      el.textContent?.includes("the proof uses the bound"),
    ) as HTMLElement | undefined;
    expect(fullSpan).toBeDefined();
    const fullSpanRect = fullSpan!.getBoundingClientRect();

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "the");

    const countEl = () => screen.container.querySelector("[data-pdf-find-count]") as HTMLElement;
    await expect.poll(() => countEl().textContent?.trim()).toBe("1 of 2");

    await expect
      .poll(() =>
        screen.container.querySelector(
          '[data-pdf-find-overlay] [data-pdf-find-current="true"][data-pdf-find-hit="0"]',
        ),
      )
      .not.toBeNull();
    const hit0 = screen.container.querySelector(
      '[data-pdf-find-overlay] [data-pdf-find-current="true"][data-pdf-find-hit="0"]',
    ) as HTMLElement;
    const rect0 = hit0.getBoundingClientRect();

    const findCanvas = screen.container.querySelector(
      "[data-pdf-find-overlay] canvas[data-pdf-find-canvas]",
    ) as HTMLCanvasElement | null;
    expect(findCanvas).not.toBeNull();
    await expect.poll(() => findCanvas?.getAttribute("data-pdf-find-hits")).toBe("2");

    await userEvent.click(screen.getByRole("button", { name: "Next match" }));
    await expect.poll(() => countEl().textContent?.trim()).toBe("2 of 2");
    await expect
      .poll(() =>
        screen.container.querySelector(
          '[data-pdf-find-overlay] [data-pdf-find-current="true"][data-pdf-find-hit="1"]',
        ),
      )
      .not.toBeNull();
    const hit1 = screen.container.querySelector(
      '[data-pdf-find-overlay] [data-pdf-find-current="true"][data-pdf-find-hit="1"]',
    ) as HTMLElement;
    const rect1 = hit1.getBoundingClientRect();
    // Both highlights must be narrower than the full span and sit at distinct horizontal positions.
    expect(rect0.width).toBeLessThan(fullSpanRect.width * 0.4);
    expect(rect1.width).toBeLessThan(fullSpanRect.width * 0.4);
    expect(rect1.left).toBeGreaterThan(rect0.right + 10);
  });

  it("sets touch-action: none on the region overlay and completes a touch drag annotation without cancelling", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:touch-region-drag";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-touch-region")}
        threadTitle="Touch region drag"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(window.getComputedStyle(overlay).touchAction).toBe("none");

    const box = overlay.getBoundingClientRect();
    const startX = box.left + box.width * 0.2;
    const startY = box.top + box.height * 0.2;
    const endX = box.left + box.width * 0.65;
    const endY = box.top + box.height * 0.4;

    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 7,
        pointerType: "touch",
        button: 0,
        clientX: startX,
        clientY: startY,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 7,
        pointerType: "touch",
        button: 0,
        clientX: endX,
        clientY: endY,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
      .not.toBeNull();

    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 7,
        pointerType: "touch",
        button: 0,
        clientX: endX,
        clientY: endY,
        bubbles: true,
        cancelable: true,
      }),
    );

    const draftInput = screen.getByRole("textbox", { name: "Note instruction" });
    await expect.element(draftInput).toBeVisible();
    await userEvent.type(draftInput, "Touch region note");
    await userEvent.click(screen.getByRole("button", { name: "Add note" }));

    await expect.poll(() => client.listAnnotations("project-touch-region").length).toBe(2);
    expect(client.listAnnotations("project-touch-region")[1]).toMatchObject({
      kind: "region",
      comment: "Touch region note",
    });
  });

  it("only advertises digit shortcuts while Magic Pen is active so digits reach the composer in Select mode", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:digits-outside-magic";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";
    const typed: string[] = [];

    function DigitCaptureChatStub() {
      const backgroundThread = use(BackgroundThreadContext);
      useEffect(() => {
        if (backgroundThread) return;
        const onKeyDown = (event: KeyboardEvent) => {
          if (shouldTypeToFocusComposer(event)) {
            typed.push(event.key);
            event.preventDefault();
            event.stopPropagation();
          }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
      }, [backgroundThread]);
      return (
        <div data-testid="docked-chat" data-chat-docked="true">
          Chat
        </div>
      );
    }

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<DigitCaptureChatStub />}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-digits")}
        threadTitle="Digit ownership test"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const manuscript = screen.container.querySelector(
      "[data-papilot-manuscript-workspace]",
    ) as HTMLElement;
    expect(manuscript.getAttribute("data-active-surface-keyshortcuts")?.split(/\s+/)).not.toContain(
      "1",
    );

    // With Select active and focus on body, typing '1' must reach the composer instead of being swallowed.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard("1");
    expect(typed).toEqual(["1"]);

    // Switch to Magic Pen ('q'): now '1' is advertised and consumed by Magic Pen without leaking to composer.
    await userEvent.keyboard("q");
    await expect
      .element(screen.getByRole("button", { name: "Magic pen" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(manuscript.getAttribute("data-active-surface-keyshortcuts")?.split(/\s+/)).toContain(
      "1",
    );

    await userEvent.keyboard("1");
    expect(typed).toEqual(["1"]);
  });

  it("hides the resize separator on phone viewports and resizes the intermediate split when dragged", async () => {
    const storageKey = "papilot:test:panels:phone-and-split-resize";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    // 1. Phone viewport (<= 680px): no resize separator may intercept taps on either surface.
    await page.viewport(390, 844);
    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-resize-mobile")}
        threadTitle="Phone & split resize"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    expect(screen.container.querySelector('[role="separator"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(screen.container.querySelector('[role="separator"]')).toBeNull();

    // 2. Intermediate split (681–767px): bottom separator appears and actually resizes the panes.
    await page.viewport(720, 800);
    await expect.poll(() => screen.container.querySelector('[role="separator"]')).not.toBeNull();

    const panelGroup = screen.container.querySelector(
      '.papilot-panel-group[data-group="single"]',
    ) as HTMLElement;
    const middlePane = screen.container.querySelector(".papilot-panel-middle") as HTMLElement;
    const separator = screen.container.querySelector('[role="separator"]') as HTMLElement;

    const panelHeightBefore = panelGroup.getBoundingClientRect().height;
    const middleHeightBefore = middlePane.getBoundingClientRect().height;
    const sepBox = separator.getBoundingClientRect();
    const startX = sepBox.left + sepBox.width / 2;
    const startY = sepBox.top + sepBox.height / 2;

    separator.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: startX,
        clientY: startY,
        bubbles: true,
        cancelable: true,
      }),
    );
    separator.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: startX,
        clientY: startY - 96,
        bubbles: true,
        cancelable: true,
      }),
    );
    separator.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: startX,
        clientY: startY - 96,
        bubbles: true,
        cancelable: true,
      }),
    );

    await expect
      .poll(() => Math.round(panelGroup.getBoundingClientRect().height))
      .toBeGreaterThan(Math.round(panelHeightBefore) + 60);
    expect(middlePane.getBoundingClientRect().height).toBeLessThan(middleHeightBefore - 60);
  });

  it("cancels region drag on two-finger touch pinch and zooms the PDF without opening a note draft", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-pinch-zoom";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-region-pinch")}
        threadTitle="Region pinch zoom"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const pageEl = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const widthBefore = pageEl.getBoundingClientRect().width;
    const box = overlay.getBoundingClientRect();
    const cy = box.top + box.height * 0.3;

    // First finger starts, second finger joins for a two-finger pinch-out gesture.
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 10,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.4,
        clientY: cy,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 11,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.6,
        clientY: cy,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 10,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.2,
        clientY: cy,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 11,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.8,
        clientY: cy,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 11,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.8,
        clientY: cy,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 10,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.2,
        clientY: cy,
        bubbles: true,
        cancelable: true,
      }),
    );

    // Zoom must increase and no annotation draft dialog may open.
    await expect
      .poll(() => Math.round(pageEl.getBoundingClientRect().width))
      .toBeGreaterThan(Math.round(widthBefore) + 120);
    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();
    expect(screen.container.querySelector('[data-pdf-page="1"] .border-dashed')).toBeNull();
    expect(client.listAnnotations("project-region-pinch").length).toBe(1);
  });

  it("scrolls horizontally to reveal an offscreen PDF Find hit when zoomed on a narrow viewport", async () => {
    await page.viewport(720, 800);
    const storageKey = "papilot:test:panels:find-horizontal-reveal";
    window.localStorage.removeItem(storageKey);
    const wideBytes = makeLinesPdfBytes([
      { x: 40, y: 720, text: "leftstart", size: 16 },
      { x: 470, y: 720, text: "rightedge", size: 16 },
    ]);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => wideBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-horizontal")}
        threadTitle="Horizontal Find reveal"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    // Zoom in so the page overflows horizontally when narrowed to a phone width.
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" });
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);
    await page.viewport(390, 844);

    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    await expect.poll(() => scrollHost.scrollWidth).toBeGreaterThan(scrollHost.clientWidth + 200);
    scrollHost.scrollLeft = 0;

    const scrollToCalls: Array<ScrollToOptions> = [];
    const origScrollTo = scrollHost.scrollTo.bind(scrollHost);
    const scrollToSpy = vi
      .spyOn(scrollHost, "scrollTo")
      .mockImplementation((optionsOrX?: ScrollToOptions | number, y?: number) => {
        if (typeof optionsOrX === "object" && optionsOrX !== null) {
          scrollToCalls.push(optionsOrX);
          origScrollTo(optionsOrX);
          return;
        }
        origScrollTo(optionsOrX ?? 0, y ?? 0);
      });

    try {
      await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
      await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "rightedge");
      await expect
        .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim())
        .toBe("1 of 1");

      await expect.poll(() => scrollHost.scrollLeft, { timeout: 5_000 }).toBeGreaterThan(150);
      const horizontalRevealCall = scrollToCalls.find(
        (opts) => typeof opts.left === "number" && opts.left > 150,
      );
      expect(horizontalRevealCall?.behavior).toBe("instant");
      await expect
        .poll(() => {
          const active = screen.container.querySelector(
            '[data-pdf-find-overlay] [data-pdf-find-current="true"]',
          ) as HTMLElement | null;
          if (!active) return false;
          const hostRect = scrollHost.getBoundingClientRect();
          const hitRect = active.getBoundingClientRect();
          return hitRect.left >= hostRect.left && hitRect.right <= hostRect.right;
        })
        .toBe(true);
    } finally {
      scrollToSpy.mockRestore();
    }
  });

  it("ignores IME composing Enter and Escape in the PDF Find input", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-ime-guard";
    window.localStorage.removeItem(storageKey);
    const singleRunBytes = makeSingleRunPdfBytes("the proof uses the bound");
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => singleRunBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-ime")}
        threadTitle="Find IME guard"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    const findInput = screen.container.querySelector(
      '[data-pdf-find-bar] input[aria-label="Search the PDF"]',
    ) as HTMLInputElement;
    await userEvent.type(findInput, "the");
    const countEl = () => screen.container.querySelector("[data-pdf-find-count]") as HTMLElement;
    await expect.poll(() => countEl().textContent?.trim()).toBe("1 of 2");

    const composingEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    findInput.dispatchEvent(composingEnter);
    expect(composingEnter.defaultPrevented).toBe(false);
    expect(countEl().textContent?.trim()).toBe("1 of 2");

    const imeKeyCodeEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    findInput.dispatchEvent(imeKeyCodeEnter);
    expect(imeKeyCodeEnter.defaultPrevented).toBe(false);
    expect(countEl().textContent?.trim()).toBe("1 of 2");

    const composingEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    findInput.dispatchEvent(composingEsc);
    expect(composingEsc.defaultPrevented).toBe(false);
    expect(screen.container.querySelector("[data-pdf-find-bar]")).not.toBeNull();

    // Non-composing Enter advances and Escape closes normally.
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => countEl().textContent?.trim()).toBe("2 of 2");
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();
  });

  it("matches ligature PDF Find queries end-to-end and highlights only the matched word", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-ligature";
    window.localStorage.removeItem(storageKey);
    const pdfBytes = makeSingleRunPdfBytes("the office desk has papers");
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => pdfBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-ligature")}
        threadTitle="Find ligature"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "o\uFB03ce");
    await expect
      .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim())
      .toBe("1 of 1");
    await expect
      .poll(() =>
        screen.container.querySelector('[data-pdf-find-overlay] [data-pdf-find-current="true"]'),
      )
      .not.toBeNull();
  });

  it("renders thousands of dense Find matches on one canvas without DOM explosion or stepping jank", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-dense-perf";
    window.localStorage.removeItem(storageKey);
    const line = "e ".repeat(50).trim();
    const denseLines = Array.from({ length: 60 }, (_, idx) => ({
      x: 36,
      y: 760 - idx * 12,
      text: line,
      size: 10,
    }));
    const denseBytes = makeLinesPdfBytes(denseLines);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => denseBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-dense")}
        threadTitle="Dense Find perf"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "e");

    const countEl = () => screen.container.querySelector("[data-pdf-find-count]") as HTMLElement;
    await expect.poll(() => countEl().textContent?.trim(), { timeout: 10_000 }).toBe("1 of 3000");

    const overlay = screen.container.querySelector("[data-pdf-find-overlay]") as HTMLElement;
    const findCanvas = overlay.querySelector("canvas[data-pdf-find-canvas]") as HTMLCanvasElement;
    expect(findCanvas).not.toBeNull();
    await expect.poll(() => findCanvas.getAttribute("data-pdf-find-hits")).toBe("3000");

    // 3,000 matches must render via 1 canvas + active highlight element(s), never 3,000 DOM nodes.
    expect(overlay.querySelectorAll("*").length).toBeLessThanOrEqual(8);

    // Stepping Next match 5 times must not re-measure all 3,000 hits or blow up DOM node count.
    const getClientRectsSpy = vi.spyOn(Range.prototype, "getClientRects");
    try {
      const nextBtn = screen.container.querySelector(
        'button[aria-label="Next match"]',
      ) as HTMLButtonElement;
      for (let step = 2; step <= 6; step += 1) {
        nextBtn.click();
        await expect.poll(() => countEl().textContent?.trim()).toBe(`${step} of 3000`);
      }
      expect(getClientRectsSpy.mock.calls.length).toBeLessThanOrEqual(20);
      expect(overlay.querySelectorAll("*").length).toBeLessThanOrEqual(8);

      // Burst mutations inside the text layer must coalesce into one rAF rather than measuring synchronously.
      getClientRectsSpy.mockClear();
      const textLayer = screen.container.querySelector(
        '[data-pdf-page="1"] [data-pdf-text-layer]',
      ) as HTMLElement;
      for (let burst = 0; burst < 5; burst += 1) {
        const marker = document.createElement("span");
        textLayer.appendChild(marker);
        marker.remove();
      }
      // Flush microtasks (MutationObserver callback) without advancing rAF: 0 synchronous Range reads.
      await Promise.resolve();
      expect(getClientRectsSpy.mock.calls.length).toBe(0);
    } finally {
      getClientRectsSpy.mockRestore();
    }
  });

  it("paints newly measured Find highlights at the glyph rect after scrolling", async () => {
    await page.viewport(1280, 600);
    const storageKey = "papilot:test:panels:find-scroll-canvas-align";
    window.localStorage.removeItem(storageKey);
    const line = "e ".repeat(50).trim();
    const denseLines = Array.from({ length: 60 }, (_, idx) => ({
      x: 36,
      y: 760 - idx * 12,
      text: line,
      size: 10,
    }));
    const denseBytes = makeLinesPdfBytes(denseLines);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => denseBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "600px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-scroll-align")}
        threadTitle="Scroll Find alignment"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    // Zoom in so page 1 is tall enough to scroll 996px down past the overscan window.
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" });
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);

    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    await expect
      .poll(() => scrollHost.scrollHeight)
      .toBeGreaterThan(scrollHost.clientHeight + 1000);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "e");
    await expect
      .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim(), {
        timeout: 10_000,
      })
      .toBe("1 of 3000");

    // Scroll 996px down so previously offscreen spans near the bottom enter the viewport and are measured.
    scrollHost.scrollTop = 996;
    scrollHost.dispatchEvent(new Event("scroll"));

    const pageEl = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const findCanvas = screen.container.querySelector(
      "[data-pdf-find-overlay] canvas[data-pdf-find-canvas]",
    ) as HTMLCanvasElement;

    await expect
      .poll(
        () => {
          const hostRect = scrollHost.getBoundingClientRect();
          const pageRect = pageEl.getBoundingClientRect();
          if (findCanvas.width === 0 || findCanvas.height === 0) return 0;
          const ctx = findCanvas.getContext("2d");
          if (!ctx) return 0;
          const spans = Array.from(
            screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span'),
          );
          const visibleLowerSpan = spans.find((el) => {
            const rect = el.getBoundingClientRect();
            return (
              el.textContent?.includes("e") &&
              rect.top > hostRect.top + 80 &&
              rect.bottom < hostRect.bottom - 80 &&
              rect.top - pageRect.top > pageRect.height * 0.55
            );
          });
          if (!visibleLowerSpan?.firstChild) return 0;
          const textNode = visibleLowerSpan.firstChild;
          const offset = (textNode.textContent ?? "").indexOf("e");
          if (offset < 0) return 0;
          const range = document.createRange();
          range.setStart(textNode, offset);
          range.setEnd(textNode, offset + 1);
          const glyphRect = range.getBoundingClientRect();
          const cx = Math.floor(
            ((glyphRect.left + glyphRect.width / 2 - pageRect.left) / pageRect.width) *
              findCanvas.width,
          );
          const cy = Math.floor(
            ((glyphRect.top + glyphRect.height / 2 - pageRect.top) / pageRect.height) *
              findCanvas.height,
          );
          if (cx < 0 || cy < 0 || cx >= findCanvas.width || cy >= findCanvas.height) return 0;
          return ctx.getImageData(cx, cy, 1, 1).data[3] ?? 0;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
  });

  it("cancels Region drag and zooms when a two-finger pinch straddles two pages", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-cross-page-pinch";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-cross-page-pinch")}
        threadTitle="Cross-page pinch"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="2"]'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const overlay1 = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const overlay2 = screen.container.querySelector(
      '[data-pdf-page="2"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const widthBefore = page1.getBoundingClientRect().width;
    const box1 = overlay1.getBoundingClientRect();
    const box2 = overlay2.getBoundingClientRect();

    // Put finger 1 on page 1 bottom and finger 2 on page 2 top, then spread vertically.
    overlay1.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 21,
        pointerType: "touch",
        button: 0,
        clientX: box1.left + box1.width * 0.5,
        clientY: box1.bottom - 30,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay2.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 22,
        pointerType: "touch",
        button: 0,
        clientX: box2.left + box2.width * 0.5,
        clientY: box2.top + 30,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay1.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 21,
        pointerType: "touch",
        button: 0,
        clientX: box1.left + box1.width * 0.5,
        clientY: box1.bottom - 140,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay2.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 22,
        pointerType: "touch",
        button: 0,
        clientX: box2.left + box2.width * 0.5,
        clientY: box2.top + 140,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay2.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 22,
        pointerType: "touch",
        button: 0,
        clientX: box2.left + box2.width * 0.5,
        clientY: box2.top + 140,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay1.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 21,
        pointerType: "touch",
        button: 0,
        clientX: box1.left + box1.width * 0.5,
        clientY: box1.bottom - 140,
        bubbles: true,
        cancelable: true,
      }),
    );

    await expect
      .poll(() => Math.round(page1.getBoundingClientRect().width))
      .toBeGreaterThan(Math.round(widthBefore) + 100);
    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();
    expect(screen.container.querySelector(".border-dashed")).toBeNull();
    expect(client.listAnnotations("project-cross-page-pinch").length).toBe(1);
  });

  it("clears Region drag on lostpointercapture so a subsequent single touch does not jump zoom", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-lost-capture";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-lost-capture")}
        threadTitle="Region lost pointer capture"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"]'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const widthBefore = page1.getBoundingClientRect().width;
    const box = overlay.getBoundingClientRect();

    // Start a mouse drag on the overlay, then lose pointer capture and lift outside.
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: box.left + box.width * 0.2,
        clientY: box.top + box.height * 0.2,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: box.left + box.width * 0.6,
        clientY: box.top + box.height * 0.4,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
      .not.toBeNull();

    // Trigger ONLY lostpointercapture on the scroll host (the capture owner, with no bubbling
    // pointerup) so removing the lostpointercapture handler leaves the Region draft stuck.
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    scrollHost.dispatchEvent(
      new PointerEvent("lostpointercapture", {
        pointerId: 1,
        pointerType: "mouse",
        bubbles: true,
      }),
    );

    // Dashed rectangle must disappear immediately and no draft dialog may open.
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
      .toBeNull();
    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();

    // Release capture via a tool switch during a held mouse drag, then reuse the same mouse
    // pointerId (1) for a second drag and deliver lostpointercapture during that second drag:
    // no stale release marker may swallow lostpointercapture or leave the Region draft visible.
    const capturedPointers = new Set<number>();
    const setCapSpy = vi.spyOn(scrollHost, "setPointerCapture").mockImplementation((id) => {
      capturedPointers.add(id);
    });
    const hasCapSpy = vi
      .spyOn(scrollHost, "hasPointerCapture")
      .mockImplementation((id) => capturedPointers.has(id));
    const releaseCapSpy = vi.spyOn(scrollHost, "releasePointerCapture").mockImplementation((id) => {
      if (capturedPointers.delete(id)) {
        scrollHost.dispatchEvent(
          new PointerEvent("lostpointercapture", {
            pointerId: id,
            pointerType: "mouse",
            bubbles: true,
          }),
        );
      }
    });
    try {
      overlay.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          clientX: box.left + box.width * 0.2,
          clientY: box.top + box.height * 0.2,
          bubbles: true,
          cancelable: true,
        }),
      );
      overlay.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          clientX: box.left + box.width * 0.55,
          clientY: box.top + box.height * 0.35,
          bubbles: true,
          cancelable: true,
        }),
      );
      await expect
        .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
        .not.toBeNull();
      expect(scrollHost.hasPointerCapture(1)).toBe(true);

      // Switching tools via keyboard/programmatic click while the pointer stays held releases
      // capture after effectiveTool has left "region", so a stale release marker would outlive
      // this gesture and survive into the next drag with reused mouse pointerId 1.
      (screen.getByRole("button", { name: "Select" }).element() as HTMLButtonElement).click();
      await expect
        .poll(() => screen.container.querySelector('[data-pdf-tool-active="select"]'))
        .not.toBeNull();
      expect(releaseCapSpy).toHaveBeenCalledWith(1);
      expect(scrollHost.hasPointerCapture(1)).toBe(false);

      // Return to Region and reuse mouse pointerId 1 for a second drag.
      (screen.getByRole("button", { name: "Region" }).element() as HTMLButtonElement).click();
      await expect
        .poll(() =>
          screen.container.querySelector('[data-pdf-page="1"] [data-pdf-capture-overlay]'),
        )
        .not.toBeNull();
      const overlayAfterReset = screen.container.querySelector(
        '[data-pdf-page="1"] [data-pdf-capture-overlay]',
      ) as HTMLElement;
      overlayAfterReset.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          clientX: box.left + box.width * 0.25,
          clientY: box.top + box.height * 0.25,
          bubbles: true,
          cancelable: true,
        }),
      );
      overlayAfterReset.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          clientX: box.left + box.width * 0.6,
          clientY: box.top + box.height * 0.45,
          bubbles: true,
          cancelable: true,
        }),
      );
      await expect
        .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
        .not.toBeNull();

      // Deliver lostpointercapture during the second drag (capture lost externally, no pointerup).
      capturedPointers.delete(1);
      scrollHost.dispatchEvent(
        new PointerEvent("lostpointercapture", {
          pointerId: 1,
          pointerType: "mouse",
          bubbles: true,
        }),
      );
      await expect
        .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
        .toBeNull();
      expect(
        screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
      ).toBeNull();
    } finally {
      releaseCapSpy.mockRestore();
      hasCapSpy.mockRestore();
      setCapSpy.mockRestore();
    }

    // A subsequent single-touch drag must NOT treat the stale mouse pointer as a pinch-zoom.
    const activeOverlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    activeOverlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 30,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.25,
        clientY: box.top + box.height * 0.25,
        bubbles: true,
        cancelable: true,
      }),
    );
    activeOverlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 30,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.65,
        clientY: box.top + box.height * 0.45,
        bubbles: true,
        cancelable: true,
      }),
    );
    activeOverlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 30,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.65,
        clientY: box.top + box.height * 0.45,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(Math.abs(page1.getBoundingClientRect().width - widthBefore)).toBeLessThan(2);
    await expect
      .poll(() => screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'))
      .not.toBeNull();
  });

  it("performs O(1) canvas fillRect work when stepping Next across dense Find matches", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-o1-next";
    window.localStorage.removeItem(storageKey);
    const line = "e ".repeat(50).trim();
    const denseLines = Array.from({ length: 60 }, (_, idx) => ({
      x: 36,
      y: 760 - idx * 12,
      text: line,
      size: 10,
    }));
    const denseBytes = makeLinesPdfBytes(denseLines);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => denseBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-o1-next")}
        threadTitle="O(1) Next paint"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "e");
    const countEl = () => screen.container.querySelector("[data-pdf-find-count]") as HTMLElement;
    await expect.poll(() => countEl().textContent?.trim(), { timeout: 10_000 }).toBe("1 of 3000");

    // Wait until initial time-sliced canvas painting has settled.
    const findCanvas = screen.container.querySelector(
      "[data-pdf-find-overlay] canvas[data-pdf-find-canvas]",
    ) as HTMLCanvasElement;
    await expect.poll(() => findCanvas.getAttribute("data-pdf-find-hits")).toBe("3000");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const fillRectSpy = vi.spyOn(CanvasRenderingContext2D.prototype, "fillRect");
    try {
      // Allow any trailing slice to complete before measuring Next steps.
      await expect
        .poll(
          () => {
            const count = fillRectSpy.mock.calls.length;
            fillRectSpy.mockClear();
            return count;
          },
          { timeout: 5_000, interval: 60 },
        )
        .toBe(0);

      const nextBtn = screen.container.querySelector(
        'button[aria-label="Next match"]',
      ) as HTMLButtonElement;
      for (let step = 2; step <= 6; step += 1) {
        nextBtn.click();
        await expect.poll(() => countEl().textContent?.trim()).toBe(`${step} of 3000`);
      }
      // Stepping Next over already-measured matches must not repaint all 2,999 inactive hits.
      expect(fillRectSpy.mock.calls.length).toBeLessThanOrEqual(10);
    } finally {
      fillRectSpy.mockRestore();
    }
  });

  it("allocates the Find canvas only when hits exist, releases on close, and repaints on DPR change", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-canvas-memory-dpr";
    window.localStorage.removeItem(storageKey);
    const pdfBytes = makeSingleRunPdfBytes("the proof uses the bound");
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => pdfBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    const origDprDescriptor = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    let fakeDpr = 1;
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      get: () => fakeDpr,
    });
    const dprListeners = new Set<() => void>();
    const origMatchMedia = window.matchMedia.bind(window);
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      if (query.includes("dppx")) {
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
            if (typeof listener === "function") {
              dprListeners.add(() => listener(new Event("change")));
            }
          },
          removeEventListener: () => undefined,
          dispatchEvent: () => true,
        } as unknown as MediaQueryList;
      }
      return origMatchMedia(query);
    });

    try {
      await using screen = await render(
        <PaperWorkspaceLayout
          chat={<div data-testid="docked-chat">Chat</div>}
          target={makeTarget()}
          chatInstanceKey="thread-paper-1"
          projectId={ProjectId.make("project-find-canvas-mem")}
          threadTitle="Find canvas memory & DPR"
          client={client}
          storageKey={storageKey}
        />,
        { container },
      );

      await expect
        .poll(
          () =>
            screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
              .length,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);

      const findCanvas = screen.container.querySelector(
        "[data-pdf-find-overlay] canvas[data-pdf-find-canvas]",
      ) as HTMLCanvasElement;
      expect(findCanvas.width).toBe(0);
      expect(findCanvas.height).toBe(0);

      // Zero-hit query must NOT allocate a backing store.
      await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
      const findInput = screen.getByRole("textbox", { name: "Search the PDF" });
      await userEvent.type(findInput, "zzzz_no_match");
      await expect
        .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim())
        .toBe("No matches");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(findCanvas.width).toBe(0);
      expect(findCanvas.height).toBe(0);

      // Matching query allocates at DPR 1.
      await userEvent.clear(findInput);
      await userEvent.type(findInput, "the");
      await expect.poll(() => findCanvas.width).toBeGreaterThan(0);
      const dpr1Width = findCanvas.width;
      expect(Math.max(findCanvas.width, findCanvas.height)).toBeLessThanOrEqual(2048);

      // Simulate DPR 1 -> 2 change at fixed viewport size: backing store must update.
      expect(dprListeners.size).toBeGreaterThan(0);
      fakeDpr = 2;
      for (const listener of Array.from(dprListeners)) {
        listener();
      }
      await expect.poll(() => findCanvas.width).toBeGreaterThan(dpr1Width);

      // Closing Find must release the canvas backing store back to 0x0.
      await userEvent.click(screen.getByRole("button", { name: "Close search" }));
      await expect.poll(() => findCanvas.width).toBe(0);
      expect(findCanvas.height).toBe(0);
    } finally {
      matchMediaSpy.mockRestore();
      if (origDprDescriptor) {
        Object.defineProperty(window, "devicePixelRatio", origDprDescriptor);
      }
    }
  });

  it("keeps the PDF text layer absolutely positioned so Find highlights align near the top of the page", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:text-layer-position";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    const lazyPdfCssTags = Array.from(
      document.querySelectorAll<HTMLStyleElement>('style[data-vite-dev-id*="pdfViewer.css"]'),
    );
    expect(lazyPdfCssTags.length).toBeGreaterThan(0);
    for (const styleTag of lazyPdfCssTags) {
      styleTag.disabled = true;
    }

    try {
      await using screen = await render(
        <PaperWorkspaceLayout
          chat={<div data-testid="docked-chat">Chat</div>}
          target={makeTarget()}
          chatInstanceKey="thread-paper-1"
          projectId={ProjectId.make("project-text-layer-pos")}
          threadTitle="Text layer positioning"
          client={client}
          storageKey={storageKey}
        />,
        { container },
      );

      await expect
        .poll(
          () =>
            screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
              .length,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);

      const pageEl = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
      const textLayer = screen.container.querySelector(
        '[data-pdf-page="1"] [data-pdf-text-layer]',
      ) as HTMLElement;
      const firstSpan = textLayer.querySelector("span") as HTMLElement;
      // Even without the lazy pdfViewer.css chunk, eager styles.css + utility classes must
      // keep [data-pdf-text-layer] and its spans absolutely positioned over the page canvas.
      expect(window.getComputedStyle(textLayer).position).toBe("absolute");
      expect(window.getComputedStyle(firstSpan).position).toBe("absolute");

      await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
      await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "the");
      await expect
        .poll(() =>
          screen.container.querySelector('[data-pdf-find-overlay] [data-pdf-find-current="true"]'),
        )
        .not.toBeNull();

      const pageRect = pageEl.getBoundingClientRect();
      const firstHitRect = screen.container
        .querySelector('[data-pdf-find-overlay] [data-pdf-find-current="true"]')!
        .getBoundingClientRect();
      // The first "the" is in the page title ("Write on the page...") in the top 35% of page 1.
      const relativeY = (firstHitRect.top - pageRect.top) / pageRect.height;
      expect(relativeY).toBeGreaterThan(0.05);
      expect(relativeY).toBeLessThan(0.35);
    } finally {
      for (const styleTag of lazyPdfCssTags) {
        styleTag.disabled = false;
      }
    }
  });

  it("culls offscreen Find spans until scrolled into view", async () => {
    await page.viewport(1000, 360);
    const storageKey = "papilot:test:panels:find-viewport-culling";
    window.localStorage.removeItem(storageKey);
    const spacedLines = Array.from({ length: 50 }, (_, idx) => ({
      x: 48,
      y: 770 - idx * 15,
      text: `line ${idx} target`,
      size: 10,
    }));
    const pdfBytes = makeLinesPdfBytes(spacedLines);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => pdfBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "360px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-culling")}
        threadTitle="Find viewport culling"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(50);

    // Zoom so page 1 is >1300px tall inside the 360px scroll host (bottom lines sit well below overscan).
    const textLayerEl = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-text-layer]',
    ) as HTMLElement;
    const initialScale = Number(textLayerEl.style.getPropertyValue("--total-scale-factor"));
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" });
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);
    await userEvent.click(zoomInBtn);
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    await expect.poll(() => scrollHost.scrollHeight).toBeGreaterThan(1300);
    // Wait for the 120ms debounced PDF.js TextLayer re-render at the zoomed scale to finish
    // before spying on Range.getClientRects, so the spy only counts the Find search pass.
    await expect
      .poll(
        () =>
          Number(textLayerEl.style.getPropertyValue("--total-scale-factor")) > initialScale * 1.4 &&
          textLayerEl.querySelectorAll("span").length >= 50,
        { timeout: 10_000 },
      )
      .toBe(true);
    scrollHost.scrollTop = 0;

    const getClientRectsSpy = vi.spyOn(Range.prototype, "getClientRects");
    try {
      await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
      getClientRectsSpy.mockClear();
      await userEvent.fill(screen.getByRole("textbox", { name: "Search the PDF" }), "target");
      await expect
        .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim())
        .toBe("1 of 50");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const initialReads = getClientRectsSpy.mock.calls.length;
      // Only hits inside the viewport + overscan should be measured initially (well below all 50).
      expect(initialReads).toBeGreaterThan(0);
      expect(initialReads).toBeLessThan(35);

      // Scrolling to the bottom must trigger measurement of the newly visible offscreen hits.
      scrollHost.scrollTop = scrollHost.scrollHeight;
      scrollHost.dispatchEvent(new Event("scroll"));
      await expect
        .poll(() => getClientRectsSpy.mock.calls.length)
        .toBeGreaterThan(initialReads + 5);
    } finally {
      getClientRectsSpy.mockRestore();
    }
  });

  it("splits dense Find measurement across multiple animation frames under the time budget", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-time-budget";
    window.localStorage.removeItem(storageKey);
    const line = "e ".repeat(50).trim();
    const denseLines = Array.from({ length: 60 }, (_, idx) => ({
      x: 36,
      y: 760 - idx * 12,
      text: line,
      size: 10,
    }));
    const denseBytes = makeLinesPdfBytes(denseLines);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => denseBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-find-budget")}
        threadTitle="Find time budget"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    let virtualMs = 0;
    let readsInCurrentFrame = 0;
    const frameReadCounts: number[] = [];
    const origGetClientRects = Range.prototype.getClientRects;
    const origRaf = window.requestAnimationFrame.bind(window);

    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualMs);
    const getClientRectsSpy = vi
      .spyOn(Range.prototype, "getClientRects")
      .mockImplementation(function (this: Range) {
        virtualMs += 0.25;
        readsInCurrentFrame += 1;
        return origGetClientRects.call(this);
      });
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      origRaf((ts) => {
        readsInCurrentFrame = 0;
        callback(ts);
        if (readsInCurrentFrame > 0) {
          frameReadCounts.push(readsInCurrentFrame);
        }
      }),
    );

    try {
      await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
      await userEvent.type(screen.getByRole("textbox", { name: "Search the PDF" }), "e");
      await expect
        .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim(), {
          timeout: 10_000,
        })
        .toBe("1 of 3000");

      await expect
        .poll(() => frameReadCounts.length, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(3);
      const maxReadsPerFrame = Math.max(...frameReadCounts);
      // With a 6ms budget and 0.25ms per read (~24 reads/frame), no single frame may measure hundreds of hits.
      expect(maxReadsPerFrame).toBeLessThan(120);
    } finally {
      rafSpy.mockRestore();
      getClientRectsSpy.mockRestore();
      perfNowSpy.mockRestore();
    }
  });

  it("cancels Region drag and zooms when a second finger lands in the inter-page gutter", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-gutter-pinch";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-gutter-pinch")}
        threadTitle="Gutter second-finger pinch"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] canvas'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const initialPage1Height = page1.getBoundingClientRect().height;
    scrollHost.scrollTop = Math.max(0, initialPage1Height - 220);
    scrollHost.dispatchEvent(new Event("scroll"));

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="2"] [data-pdf-capture-overlay]'))
      .not.toBeNull();

    const overlay1 = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const page2 = screen.container.querySelector('[data-pdf-page="2"]') as HTMLElement;
    const widthBefore = page1.getBoundingClientRect().width;
    const box1 = page1.getBoundingClientRect();
    const box2 = page2.getBoundingClientRect();
    expect(box2.top).toBeGreaterThan(box1.bottom);
    const gutterY = (box1.bottom + box2.top) / 2;
    const midX = box1.left + box1.width * 0.5;

    // Finger 1 starts dragging on page 1.
    overlay1.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 41,
        pointerType: "touch",
        button: 0,
        clientX: midX - 20,
        clientY: box1.bottom - 60,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay1.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 41,
        pointerType: "touch",
        button: 0,
        clientX: midX + 40,
        clientY: box1.bottom - 20,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
      .not.toBeNull();

    // Finger 2 lands in the inter-page gutter directly on the scroll host (no page overlay).
    scrollHost.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 42,
        pointerType: "touch",
        button: 0,
        clientX: midX,
        clientY: gutterY,
        bubbles: true,
        cancelable: true,
      }),
    );

    // Spread both fingers apart.
    scrollHost.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 41,
        pointerType: "touch",
        button: 0,
        clientX: midX - 30,
        clientY: box1.bottom - 140,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 42,
        pointerType: "touch",
        button: 0,
        clientX: midX + 30,
        clientY: gutterY + 90,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 41,
        pointerType: "touch",
        button: 0,
        clientX: midX - 30,
        clientY: box1.bottom - 140,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 42,
        pointerType: "touch",
        button: 0,
        clientX: midX + 30,
        clientY: gutterY + 90,
        bubbles: true,
        cancelable: true,
      }),
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
      .toBeNull();
    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();
    await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(widthBefore + 80);
  });

  it("keeps zooming across three consecutive spreads during a real browser-generated cross-page pinch", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-cdp-3-spread-pinch";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-cdp-pinch")}
        threadTitle="Real multi-spread cross-page pinch"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] canvas'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const initialPage1Height = page1.getBoundingClientRect().height;
    scrollHost.scrollTop = Math.max(0, initialPage1Height - 260);
    scrollHost.dispatchEvent(new Event("scroll"));

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="2"] [data-pdf-capture-overlay]'))
      .not.toBeNull();

    const page2 = screen.container.querySelector('[data-pdf-page="2"]') as HTMLElement;
    const box1 = page1.getBoundingClientRect();
    const box2 = page2.getBoundingClientRect();
    const cx = box1.left + box1.width * 0.5;
    const y1Start = box1.bottom - 50;
    const y2Start = box2.top + 50;
    const width0 = page1.getBoundingClientRect().width;

    const useCdp = await commands.supportsCdpTouch();
    if (useCdp) {
      // Real CDP touch events exercise Chromium's genuine pointer capture & lostpointercapture
      // lifecycle (unlike synthetic PointerEvent dispatch).
      await commands.dispatchTouch("touchStart", [{ id: 1, x: cx, y: y1Start }]);
      await commands.dispatchTouch("touchMove", [{ id: 1, x: cx + 25, y: y1Start + 10 }]);
      await expect
        .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
        .not.toBeNull();

      // Second finger lands on page 2, entering pinch mode.
      await commands.dispatchTouch("touchStart", [
        { id: 1, x: cx + 25, y: y1Start + 10 },
        { id: 2, x: cx, y: y2Start },
      ]);

      // Spread 1
      await commands.dispatchTouch("touchMove", [
        { id: 1, x: cx + 25, y: y1Start - 25 },
        { id: 2, x: cx, y: y2Start + 35 },
      ]);
      await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(width0 + 30);
      const width1 = page1.getBoundingClientRect().width;

      // Spread 2
      await commands.dispatchTouch("touchMove", [
        { id: 1, x: cx + 25, y: y1Start - 65 },
        { id: 2, x: cx, y: y2Start + 75 },
      ]);
      await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(width1 + 30);
      const width2 = page1.getBoundingClientRect().width;

      // Spread 3
      await commands.dispatchTouch("touchMove", [
        { id: 1, x: cx + 25, y: y1Start - 105 },
        { id: 2, x: cx, y: y2Start + 115 },
      ]);
      await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(width2 + 30);

      await commands.dispatchTouch("touchEnd", [{ id: 2, x: cx, y: y2Start + 115 }]);
      await commands.dispatchTouch("touchEnd", []);
    } else {
      scrollHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 61,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: y1Start,
          bubbles: true,
          cancelable: true,
        }),
      );
      scrollHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 62,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: y2Start,
          bubbles: true,
          cancelable: true,
        }),
      );
      let prevWidth = width0;
      for (const delta of [30, 70, 110]) {
        scrollHost.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 61,
            pointerType: "touch",
            button: 0,
            clientX: cx,
            clientY: y1Start - delta,
            bubbles: true,
            cancelable: true,
          }),
        );
        scrollHost.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 62,
            pointerType: "touch",
            button: 0,
            clientX: cx,
            clientY: y2Start + delta,
            bubbles: true,
            cancelable: true,
          }),
        );
        const expectedMin = prevWidth + 30;
        await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(expectedMin);
        prevWidth = page1.getBoundingClientRect().width;
      }
      scrollHost.dispatchEvent(
        new PointerEvent("pointerup", {
          pointerId: 61,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: y1Start - 110,
          bubbles: true,
          cancelable: true,
        }),
      );
      scrollHost.dispatchEvent(
        new PointerEvent("pointerup", {
          pointerId: 62,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: y2Start + 110,
          bubbles: true,
          cancelable: true,
        }),
      );
    }

    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();
  });

  it("ignores touch palm contact while a pen Region drag is in progress", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:region-pen-palm-rejection";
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
        projectId={ProjectId.make("project-pen-palm")}
        threadTitle="Pen palm rejection"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] canvas'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const overlay = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;
    const widthBefore = page1.getBoundingClientRect().width;
    const box = overlay.getBoundingClientRect();

    // Start a stylus/pen drag on page 1.
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 71,
        pointerType: "pen",
        button: 0,
        clientX: box.left + box.width * 0.2,
        clientY: box.top + box.height * 0.2,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 71,
        pointerType: "pen",
        button: 0,
        clientX: box.left + box.width * 0.45,
        clientY: box.top + box.height * 0.35,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] .border-dashed'))
      .not.toBeNull();

    // Two palm/touch contacts land and spread apart (which would pinch-zoom without palm
    // rejection) while the pen stays down, then both touches lift.
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 72,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.65,
        clientY: box.top + box.height * 0.55,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 73,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.72,
        clientY: box.top + box.height * 0.65,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 72,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.55,
        clientY: box.top + box.height * 0.4,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 73,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.9,
        clientY: box.top + box.height * 0.85,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 72,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.55,
        clientY: box.top + box.height * 0.4,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 73,
        pointerType: "touch",
        button: 0,
        clientX: box.left + box.width * 0.9,
        clientY: box.top + box.height * 0.85,
        bubbles: true,
        cancelable: true,
      }),
    );

    // Dual touch contacts must NOT pinch-zoom and must NOT cancel the active pen region draft.
    expect(Math.abs(page1.getBoundingClientRect().width - widthBefore)).toBeLessThan(2);
    expect(screen.container.querySelector('[data-pdf-page="1"] .border-dashed')).not.toBeNull();

    // Finishing the pen drag must open the New annotation dialog with no zoom.
    overlay.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 71,
        pointerType: "pen",
        button: 0,
        clientX: box.left + box.width * 0.6,
        clientY: box.top + box.height * 0.45,
        bubbles: true,
        cancelable: true,
      }),
    );
    overlay.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 71,
        pointerType: "pen",
        button: 0,
        clientX: box.left + box.width * 0.6,
        clientY: box.top + box.height * 0.45,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(Math.abs(page1.getBoundingClientRect().width - widthBefore)).toBeLessThan(2);
    await expect
      .poll(() => screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'))
      .not.toBeNull();
  });

  it("sizes active Find highlights tightly to narrow glyphs instead of the annotation minimum width", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-narrow-glyph-width";
    window.localStorage.removeItem(storageKey);
    const pdfBytes = makeLinesPdfBytes([{ x: 48, y: 720, text: "iii bound", size: 10 }]);
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => pdfBytes.slice(0),
    });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-narrow-glyph")}
        threadTitle="Narrow glyph Find width"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    // Zoom to 300% so 0.8% of page width (~14.7px) is far wider than a single "i" (~6.7px).
    const pageEl = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const textLayerEl = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-text-layer]',
    ) as HTMLElement;
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" });
    for (let i = 0; i < 6; i += 1) {
      await userEvent.click(zoomInBtn);
    }
    await expect.poll(() => pageEl.getBoundingClientRect().width).toBeGreaterThan(1500);
    // Wait for the debounced PDF.js TextLayer re-render at 300% zoom.
    await expect
      .poll(() => Number(textLayerEl.style.getPropertyValue("--total-scale-factor")), {
        timeout: 10_000,
      })
      .toBeGreaterThan(2.5);

    await userEvent.click(screen.getByRole("button", { name: "Find in PDF" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Search the PDF" }), "i");
    await expect
      .poll(() => screen.container.querySelector("[data-pdf-find-count]")?.textContent?.trim())
      .toBe("1 of 3");
    await expect
      .poll(() =>
        screen.container.querySelector('[data-pdf-find-overlay] [data-pdf-find-current="true"]'),
      )
      .not.toBeNull();

    const firstSpan = Array.from(textLayerEl.querySelectorAll("span")).find((el) =>
      el.textContent?.includes("i"),
    ) as HTMLElement;
    const textNode = firstSpan.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 1);
    const glyphRect = range.getBoundingClientRect();
    const pageRect = pageEl.getBoundingClientRect();
    const activeHitRect = screen.container
      .querySelector('[data-pdf-find-overlay] [data-pdf-find-current="true"]')!
      .getBoundingClientRect();

    expect(glyphRect.width).toBeGreaterThan(1);
    // Must match the glyph rect (<= 2px tolerance), not the 0.8% page-width annotation minimum.
    expect(activeHitRect.width).toBeLessThanOrEqual(glyphRect.width + 2);
    expect(activeHitRect.width).toBeLessThan(pageRect.width * 0.006);
  });

  it("keeps native gutter scrolling enabled in Region mode while restricting touch-none to page overlays", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-gutter-native-scroll";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-gutter-scroll")}
        threadTitle="Native gutter scroll in Region mode"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] canvas'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const overlay1 = screen.container.querySelector(
      '[data-pdf-page="1"] [data-pdf-capture-overlay]',
    ) as HTMLElement;

    // Drawing surface disables browser panning, while scroll host / gutters preserve native scroll.
    expect(window.getComputedStyle(overlay1).touchAction).toBe("none");
    expect(window.getComputedStyle(scrollHost).touchAction).not.toBe("none");

    const useCdp = await commands.supportsCdpTouch();
    if (useCdp) {
      // At 390x844 and scrollTop=0, both page 1 and the inter-page gutter are visible with
      // room to scroll down. Swipe upward starting in the gutter so native touch panning scrolls.
      scrollHost.scrollTop = 0;
      scrollHost.dispatchEvent(new Event("scroll"));
      await expect.poll(() => screen.container.querySelector('[data-pdf-page="2"]')).not.toBeNull();
      const box1 = page1.getBoundingClientRect();
      const box2 = screen.container.querySelector('[data-pdf-page="2"]')!.getBoundingClientRect();
      expect(box2.top).toBeGreaterThan(box1.bottom);
      const gutterY = (box1.bottom + box2.top) / 2;
      const midX = box1.left + box1.width * 0.5;

      await commands.dispatchTouch("touchStart", [{ id: 1, x: midX, y: gutterY }]);
      for (let step = 1; step <= 6; step += 1) {
        await commands.dispatchTouch("touchMove", [{ id: 1, x: midX, y: gutterY - step * 24 }]);
      }
      await commands.dispatchTouch("touchEnd", []);

      await expect.poll(() => scrollHost.scrollTop).toBeGreaterThan(50);
    }
  });

  it("re-baselines pinch scale when a third finger lands and an original finger lifts", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-pinch-rebaseline";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-pinch-rebaseline")}
        threadTitle="Pinch re-baseline"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] canvas'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    const box = page1.getBoundingClientRect();
    const widthBefore = box.width;
    const cx = box.left + box.width * 0.5;
    const yBase = box.top + 120;

    // Two-finger pinch starts 100px apart and spreads to 180px apart.
    scrollHost.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 81,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 82,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 100,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 82,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 180,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(widthBefore + 80);
    const widthAfterSpread = page1.getBoundingClientRect().width;

    // A third finger lands far away, original finger 81 lifts, and finger 83 moves 1px.
    scrollHost.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 83,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 480,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 81,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 83,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 481,
        bubbles: true,
        cancelable: true,
      }),
    );
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    // Re-baselining prevents a sudden jump from the stale 100px initialDistance.
    const widthAfterLiftMove = page1.getBoundingClientRect().width;
    expect(Math.abs(widthAfterLiftMove - widthAfterSpread)).toBeLessThan(40);

    // Spreading the remaining pair (82 & 83) further apart must keep zooming (not freeze on stale pointer IDs).
    scrollHost.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 82,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 100,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 83,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 560,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .poll(() => page1.getBoundingClientRect().width)
      .toBeGreaterThan(widthAfterLiftMove + 60);

    scrollHost.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 82,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 100,
        bubbles: true,
        cancelable: true,
      }),
    );
    scrollHost.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 83,
        pointerType: "touch",
        button: 0,
        clientX: cx,
        clientY: yBase + 560,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  it("cancels destination scroll retry on user scroll and syncs page number on scrollend", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:destination-user-scroll";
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
        projectId={ProjectId.make("project-dest-user-scroll")}
        threadTitle="Destination retry cancellation"
        client={client}
        storageKey={storageKey}
        initialMode="changes"
      />,
      { container },
    );

    // Hold rAF callbacks scheduled once pendingDestination writes scrollTop > 200 so we can
    // deterministically inject a user scroll before the settle rAF runs (without stalling PDF.js).
    const queuedRafs = new Map<number, FrameRequestCallback>();
    let nextFakeRafId = 1_000_000;
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancelRaf = window.cancelAnimationFrame.bind(window);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const host = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement | null;
      if (host && host.scrollTop > 200) {
        const id = nextFakeRafId++;
        queuedRafs.set(id, cb);
        return id;
      }
      return origRaf(cb);
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      if (queuedRafs.delete(id)) return;
      origCancelRaf(id);
    });

    try {
      await userEvent.click(screen.getByRole("button", { name: "Contents" }));
      await userEvent.click(
        page.getByRole("menuitem", { name: /2 A note has a precise address/i }),
      );

      await expect
        .poll(
          () => {
            const host = screen.container.querySelector(
              "[data-pdf-scroll-host]",
            ) as HTMLElement | null;
            return host?.scrollTop ?? 0;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThan(200);

      const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
      const targetTop = scrollHost.scrollTop;
      const userTop = Math.max(50, Math.round(targetTop - 70));

      // User scrolls upward via bare scroll event (no wheel/pointerdown) before settle rAF runs
      // so the handleScroll bare-scroll cancellation guard is exercised directly.
      scrollHost.scrollTop = userTop;
      scrollHost.dispatchEvent(new Event("scroll"));

      // Flush any still-queued rAF callbacks; the cancelled retry must NOT snap scrollTop back.
      for (const [id, cb] of Array.from(queuedRafs.entries())) {
        queuedRafs.delete(id);
        cb(0);
      }
      for (const [id, cb] of Array.from(queuedRafs.entries())) {
        queuedRafs.delete(id);
        cb(0);
      }

      expect(Math.abs(scrollHost.scrollTop - userTop)).toBeLessThanOrEqual(2);
    } finally {
      cancelSpy.mockRestore();
      rafSpy.mockRestore();
    }

    // Verify scrollend syncs activePageNumber when supported, ensuring zero native scroll events
    // fire during the scrollend assertion so removing the scrollend listener fails this test.
    if ("onscrollend" in window) {
      const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
      const pageInput = screen.container.querySelector(
        'input[aria-label="Page number"]',
      ) as HTMLInputElement;
      scrollHost.scrollTop = 0;
      scrollHost.dispatchEvent(new Event("scroll"));
      await expect.poll(() => pageInput.value).toBe("1");
      // Drain any browser-queued native scroll event from scrollTop = 0 before spying.
      await new Promise((resolve) => origRaf(() => origRaf(resolve)));

      let scrollEventsDuringScrollEnd = 0;
      const countScroll = () => {
        scrollEventsDuringScrollEnd += 1;
      };
      scrollHost.addEventListener("scroll", countScroll, { capture: true });
      const page2Top = Math.round(scrollHost.scrollHeight * 0.55);
      Object.defineProperty(scrollHost, "scrollTop", {
        configurable: true,
        get: () => page2Top,
      });
      try {
        scrollHost.dispatchEvent(new Event("scrollend"));
        await expect.poll(() => pageInput.value).toBe("2");
        expect(scrollEventsDuringScrollEnd).toBe(0);
      } finally {
        scrollHost.removeEventListener("scroll", countScroll, { capture: true });
        Reflect.deleteProperty(scrollHost, "scrollTop");
      }
    }
    await new Promise((resolve) => origRaf(resolve));
  });

  it("cancels destination scroll retry on wheel before pending settle animation frames flush", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:destination-wheel-cancel";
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
        projectId={ProjectId.make("project-dest-wheel-cancel")}
        threadTitle="Destination wheel cancel"
        client={client}
        storageKey={storageKey}
        initialMode="changes"
      />,
      { container },
    );

    const queuedRafs = new Map<number, FrameRequestCallback>();
    let nextFakeRafId = 2_000_000;
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancelRaf = window.cancelAnimationFrame.bind(window);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const host = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement | null;
      if (host && host.scrollTop > 200) {
        const id = nextFakeRafId++;
        queuedRafs.set(id, cb);
        return id;
      }
      return origRaf(cb);
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      if (queuedRafs.delete(id)) return;
      origCancelRaf(id);
    });

    try {
      await userEvent.click(screen.getByRole("button", { name: "Contents" }));
      await userEvent.click(
        page.getByRole("menuitem", { name: /2 A note has a precise address/i }),
      );

      await expect
        .poll(
          () => {
            const host = screen.container.querySelector(
              "[data-pdf-scroll-host]",
            ) as HTMLElement | null;
            return host?.scrollTop ?? 0;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThan(200);

      const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
      const targetTop = scrollHost.scrollTop;
      const userTop = Math.max(50, Math.round(targetTop - 70));

      // Dispatch ONLY a wheel event (zero scroll events) before flushing the queued settle rAFs
      // so removing the wheel listener causes the queued retry to snap scrollTop back by 70px.
      let scrollEvents = 0;
      const countScroll = () => {
        scrollEvents += 1;
      };
      scrollHost.addEventListener("scroll", countScroll, { capture: true });
      try {
        scrollHost.dispatchEvent(
          new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
        );
        scrollHost.scrollTop = userTop;

        for (const [id, cb] of Array.from(queuedRafs.entries())) {
          queuedRafs.delete(id);
          cb(0);
        }
        for (const [id, cb] of Array.from(queuedRafs.entries())) {
          queuedRafs.delete(id);
          cb(0);
        }

        expect(scrollEvents).toBe(0);
        expect(Math.abs(scrollHost.scrollTop - userTop)).toBeLessThanOrEqual(2);
      } finally {
        scrollHost.removeEventListener("scroll", countScroll, { capture: true });
      }
    } finally {
      cancelSpy.mockRestore();
      rafSpy.mockRestore();
    }
    await new Promise((resolve) => origRaf(resolve));
  });

  it("closes PDF Find on Escape from any control inside the Find bar and restores focus", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:find-keyboard-focus";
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
        projectId={ProjectId.make("project-find-focus")}
        threadTitle="PDF Find keyboard focus"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll('[data-pdf-page="1"] [data-pdf-text-layer] span')
            .length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    const findTrigger = screen.container.querySelector(
      'button[aria-label="Find in PDF"]',
    ) as HTMLButtonElement;
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    findTrigger.focus();
    await userEvent.click(findTrigger);
    await userEvent.fill(screen.getByRole("textbox", { name: "Search the PDF" }), "the");
    await expect
      .poll(
        () =>
          (
            screen.container.querySelector(
              'button[aria-label="Next match"]',
            ) as HTMLButtonElement | null
          )?.disabled,
      )
      .toBe(false);

    // Pressing Escape while focused on the "Next match" button must close Find and return focus.
    const nextBtn = screen.container.querySelector(
      'button[aria-label="Next match"]',
    ) as HTMLButtonElement;
    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect([findTrigger, scrollHost]).toContain(document.activeElement);

    // Pressing Escape inside the Find input must also return focus instead of dropping to body.
    findTrigger.focus();
    await userEvent.click(findTrigger);
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => screen.container.querySelector("[data-pdf-find-bar]")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect([findTrigger, scrollHost]).toContain(document.activeElement);
  });

  it("keeps zooming across three consecutive spreads during a gutter-first real browser pinch", async () => {
    await page.viewport(390, 844);
    const storageKey = "papilot:test:panels:region-cdp-gutter-first-pinch";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "100vw";
    container.style.height = "100vh";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Chat</div>}
        target={makeTarget()}
        chatInstanceKey="thread-paper-1"
        projectId={ProjectId.make("project-cdp-gutter-first")}
        threadTitle="Gutter-first multi-spread pinch"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    await expect
      .poll(() => screen.container.querySelector('[data-pdf-page="1"] canvas'), { timeout: 10_000 })
      .not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Region" }));
    const scrollHost = screen.container.querySelector("[data-pdf-scroll-host]") as HTMLElement;
    const page1 = screen.container.querySelector('[data-pdf-page="1"]') as HTMLElement;
    await expect.poll(() => screen.container.querySelector('[data-pdf-page="2"]')).not.toBeNull();
    const box1 = page1.getBoundingClientRect();
    const box2 = screen.container.querySelector('[data-pdf-page="2"]')!.getBoundingClientRect();
    expect(box2.top).toBeGreaterThan(box1.bottom);
    const gutterY = (box1.bottom + box2.top) / 2;
    const cx = box1.left + box1.width * 0.5;
    const y2Start = box2.top + 60;
    const width0 = page1.getBoundingClientRect().width;

    const useCdp = await commands.supportsCdpTouch();
    if (useCdp) {
      // Touch 1 starts in the inter-page gutter and moves slightly so Chromium commits implicit
      // touch capture to the gutter child before Touch 2 lands and the host claims capture.
      await commands.dispatchTouch("touchStart", [{ id: 10, x: cx, y: gutterY }]);
      await commands.dispatchTouch("touchMove", [{ id: 10, x: cx + 2, y: gutterY }]);
      await commands.dispatchTouch("touchStart", [
        { id: 10, x: cx + 2, y: gutterY },
        { id: 11, x: cx, y: y2Start },
      ]);

      // Spread 1
      await commands.dispatchTouch("touchMove", [
        { id: 10, x: cx, y: gutterY - 30 },
        { id: 11, x: cx, y: y2Start + 30 },
      ]);
      await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(width0 + 30);
      const width1 = page1.getBoundingClientRect().width;

      // Spread 2
      await commands.dispatchTouch("touchMove", [
        { id: 10, x: cx, y: gutterY - 70 },
        { id: 11, x: cx, y: y2Start + 70 },
      ]);
      await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(width1 + 30);
      const width2 = page1.getBoundingClientRect().width;

      // Spread 3
      await commands.dispatchTouch("touchMove", [
        { id: 10, x: cx, y: gutterY - 110 },
        { id: 11, x: cx, y: y2Start + 110 },
      ]);
      await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(width2 + 30);

      await commands.dispatchTouch("touchEnd", [{ id: 11, x: cx, y: y2Start + 110 }]);
      await commands.dispatchTouch("touchEnd", []);
    } else {
      const gutterChild = (scrollHost.firstElementChild as HTMLElement | null) ?? scrollHost;
      gutterChild.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 91,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: gutterY,
          bubbles: true,
          cancelable: true,
        }),
      );
      scrollHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 92,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: y2Start,
          bubbles: true,
          cancelable: true,
        }),
      );
      gutterChild.dispatchEvent(
        new PointerEvent("lostpointercapture", {
          pointerId: 91,
          pointerType: "touch",
          bubbles: true,
        }),
      );
      let prevWidth = width0;
      for (const delta of [30, 70, 110]) {
        scrollHost.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 91,
            pointerType: "touch",
            button: 0,
            clientX: cx,
            clientY: gutterY - delta,
            bubbles: true,
            cancelable: true,
          }),
        );
        scrollHost.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 92,
            pointerType: "touch",
            button: 0,
            clientX: cx,
            clientY: y2Start + delta,
            bubbles: true,
            cancelable: true,
          }),
        );
        const expectedMin = prevWidth + 30;
        await expect.poll(() => page1.getBoundingClientRect().width).toBeGreaterThan(expectedMin);
        prevWidth = page1.getBoundingClientRect().width;
      }
      scrollHost.dispatchEvent(
        new PointerEvent("pointerup", {
          pointerId: 91,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: gutterY - 110,
          bubbles: true,
          cancelable: true,
        }),
      );
      scrollHost.dispatchEvent(
        new PointerEvent("pointerup", {
          pointerId: 92,
          pointerType: "touch",
          button: 0,
          clientX: cx,
          clientY: y2Start + 110,
          bubbles: true,
          cancelable: true,
        }),
      );
    }

    expect(
      screen.container.querySelector('[role="dialog"][aria-label="New annotation"]'),
    ).toBeNull();
  });
});

// Mirrors ThreadRouteView: an extension layout docks the chat, otherwise the upstream view shows.
function ThreadRoute(props: { readonly projectId: string; readonly threadId?: string }) {
  const threadId = props.threadId ?? `thread-${props.projectId}`;
  // The route hands the layout one target object per thread, as `_chat.tsx` does.
  const target = useMemo(() => makeTarget(threadId), [threadId]);
  const projectId = ProjectId.make(props.projectId);
  const layout = useThreadLayout({ target, projectId, threadTitle: props.projectId });
  const chat = <div data-testid={`chat-${props.projectId}`}>Chat</div>;
  if (layout === null) return <div data-testid={`upstream-${props.projectId}`}>{chat}</div>;
  return layout({
    chat,
    target,
    projectId,
    threadTitle: props.projectId,
    chatInstanceKey: target.threadRef.threadId,
  });
}

const ignoreRuns = () => () => undefined;

const SAVED_PAPER = {
  projectId: ProjectId.make("project-gone"),
  main: "main.tex",
  engine: "pdflatex" as const,
  sourceDir: ".",
  haltOnError: false,
  latexmkrc: null,
  createdAt: 0,
  updatedAt: 0,
};

/** Detection whose run watchers are visible by thread id, so a test can finish a run in one. */
function watchedDetection(detect: () => Promise<boolean | null>) {
  const watching = new Map<string, () => void>();
  setPaperDetection({
    detect,
    watchRuns: (target, onFinished) => {
      const id = target.kind === "server" ? target.threadRef.threadId : target.draftId;
      watching.set(id, onFinished);
      return () => void watching.delete(id);
    },
  });
  return watching;
}

function OneThread(props: { readonly projectId: string; readonly threadId: string }) {
  return (
    <div style={{ width: 1280, height: 800, display: "flex", flexDirection: "column" }}>
      <ThreadRoute projectId={props.projectId} threadId={props.threadId} />
    </div>
  );
}

const paperWorkspace = () => document.querySelector("[data-papilot-manuscript-workspace]");

describe("paper thread routing", () => {
  it("opens a project with a LaTeX root document in the paper workspace and others in the upstream layout", async () => {
    await page.viewport(1280, 800);
    setManuscriptClient(createFixtureManuscriptClient({ compileDelayMs: 0 }));
    const asked: string[] = [];
    setPaperDetection({
      detect: async (_target, projectId) => {
        asked.push(projectId);
        return projectId === "project-paper";
      },
      watchRuns: ignoreRuns,
    });

    try {
      await using screen = await render(
        <div style={{ width: 1280, height: 800, display: "flex", flexDirection: "column" }}>
          <ThreadRoute projectId="project-paper" />
          <ThreadRoute projectId="project-code" />
        </div>,
      );
      await expect
        .poll(() => screen.container.querySelector("[data-papilot-manuscript-workspace]"))
        .not.toBeNull();
      await expect.element(screen.getByTestId("chat-project-paper")).toBeInTheDocument();
      expect(screen.container.querySelector('[data-testid="upstream-project-paper"]')).toBeNull();
      await expect.element(screen.getByTestId("upstream-project-code")).toBeInTheDocument();
      expect(screen.container.querySelectorAll("[data-papilot-manuscript-workspace]")).toHaveLength(
        1,
      );
      expect([...asked].sort()).toEqual(["project-code", "project-paper"]);
    } finally {
      resetPaperThreadModeForTests();
      setManuscriptClient(null);
    }
  });

  it("asks again when another thread of the project opens and after a run in it finishes", async () => {
    await page.viewport(1280, 800);
    setManuscriptClient(createFixtureManuscriptClient({ compileDelayMs: 0 }));
    let hasPaper = false;
    let asks = 0;
    let finishRun = () => {};
    setPaperDetection({
      detect: async () => {
        asks += 1;
        return hasPaper;
      },
      watchRuns: (_target, onFinished) => {
        finishRun = onFinished;
        return () => undefined;
      },
    });
    const workspace = () => document.querySelector("[data-papilot-manuscript-workspace]");

    try {
      await using screen = await render(
        <div style={{ width: 1280, height: 800, display: "flex", flexDirection: "column" }}>
          <ThreadRoute projectId="project-new" threadId="thread-a" />
        </div>,
      );
      await expect.poll(() => asks).toBe(1);
      await expect.element(screen.getByTestId("upstream-project-new")).toBeInTheDocument();

      hasPaper = true;
      await screen.rerender(
        <div style={{ width: 1280, height: 800, display: "flex", flexDirection: "column" }}>
          <ThreadRoute projectId="project-new" threadId="thread-b" />
        </div>,
      );
      await expect.poll(workspace).not.toBeNull();
      expect(asks).toBe(2);

      hasPaper = false;
      finishRun();
      await expect.poll(workspace).toBeNull();
      await expect.element(screen.getByTestId("upstream-project-new")).toBeInTheDocument();
      expect(asks).toBe(3);
    } finally {
      resetPaperThreadModeForTests();
      setManuscriptClient(null);
    }
  });

  it("decides from the root document the project has now, not the saved paper", async () => {
    const found = { engine: "pdflatex" as const, candidates: [], paper: SAVED_PAPER };
    const saved = async () => Exit.succeed({ paper: SAVED_PAPER });
    const detect = (main: string | null) => async () => Exit.succeed({ ...found, main });

    expect(await decidePaper({ detect: detect(null), saved })).toBe(false);
    expect(await decidePaper({ detect: detect("main.tex"), saved })).toBe(true);
  });

  it("keeps the run watcher on the thread on screen when going back to an earlier one", async () => {
    await page.viewport(1280, 800);
    setManuscriptClient(createFixtureManuscriptClient({ compileDelayMs: 0 }));
    let paper = false;
    let asks = 0;
    const watching = watchedDetection(async () => {
      asks += 1;
      return paper;
    });

    try {
      await using screen = await render(<OneThread projectId="project-new" threadId="thread-a" />);
      await expect.poll(() => [...watching.keys()]).toEqual(["thread-a"]);
      await screen.rerender(<OneThread projectId="project-new" threadId="thread-b" />);
      await expect.poll(() => [...watching.keys()]).toEqual(["thread-b"]);
      await screen.rerender(<OneThread projectId="project-new" threadId="thread-a" />);
      await expect.poll(() => [...watching.keys()]).toEqual(["thread-a"]);
      await expect.poll(() => asks).toBe(3);

      paper = true;
      watching.get("thread-a")?.();
      await expect.poll(paperWorkspace).not.toBeNull();
      expect(asks).toBe(4);
    } finally {
      resetPaperThreadModeForTests();
      setManuscriptClient(null);
    }
  });

  it("follows a thread opened while the project's detection is still out", async () => {
    await page.viewport(1280, 800);
    setManuscriptClient(createFixtureManuscriptClient({ compileDelayMs: 0 }));
    let paper = false;
    let asks = 0;
    let answerFirst = (_paper: boolean) => {};
    const watching = watchedDetection(() => {
      asks += 1;
      if (asks > 1) return Promise.resolve(paper);
      return new Promise((resolve) => {
        answerFirst = resolve;
      });
    });

    try {
      await using screen = await render(<OneThread projectId="project-new" threadId="thread-a" />);
      await expect.poll(() => asks).toBe(1);
      await screen.rerender(<OneThread projectId="project-new" threadId="thread-b" />);
      await expect.poll(() => [...watching.keys()]).toEqual(["thread-b"]);
      expect(asks).toBe(1);

      paper = true;
      answerFirst(true);
      await expect.poll(paperWorkspace).not.toBeNull();
      await expect.poll(() => asks).toBe(2);

      paper = false;
      watching.get("thread-b")?.();
      await expect.poll(paperWorkspace).toBeNull();
      await expect.element(screen.getByTestId("upstream-project-new")).toBeInTheDocument();
      expect(asks).toBe(3);
    } finally {
      resetPaperThreadModeForTests();
      setManuscriptClient(null);
    }
  });

  it("retries a dropped connection instead of answering from the saved paper", async () => {
    const saved = vi.fn(async () => Exit.succeed({ paper: null }));
    const dropped = new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({
        message: "socket closed",
        cause: new Error("socket closed"),
      }),
    });
    await expect(decidePaper({ detect: async () => Exit.fail(dropped), saved })).rejects.toBe(
      dropped,
    );
    expect(saved).not.toHaveBeenCalled();

    const readOnly = new EnvironmentAuthorizationError({
      message: "This connection may only read.",
      requiredScope: AuthOrchestrationOperateScope,
    });
    expect(
      await decidePaper({
        detect: async () => Exit.fail(readOnly),
        saved: async () => Exit.succeed({ paper: SAVED_PAPER }),
      }),
    ).toBe(true);

    const noPapilot = new PapilotRpcError({
      code: "unavailable",
      message: "This connection cannot reach Papilot.",
    });
    expect(await decidePaper({ detect: async () => Exit.fail(noPapilot), saved })).toBe(false);
  });

  it("retries a call the closing session interrupted before the protocol error arrived", async () => {
    const saved = vi.fn(async () => Exit.succeed({ paper: null }));
    await expect(
      decidePaper({ detect: async () => Exit.failCause(Cause.interrupt()), saved }),
    ).rejects.toBeDefined();
    expect(saved).not.toHaveBeenCalled();
  });

  it("asks once more when runs finish while a detection that read the empty checkout is out", async () => {
    await page.viewport(1280, 800);
    setManuscriptClient(createFixtureManuscriptClient({ compileDelayMs: 0 }));
    let paper = false;
    let asks = 0;
    let answerFirst = (_paper: boolean) => {};
    const watching = watchedDetection(() => {
      asks += 1;
      if (asks > 1) return Promise.resolve(paper);
      return new Promise((resolve) => {
        answerFirst = resolve;
      });
    });

    try {
      await using _screen = await render(<OneThread projectId="project-new" threadId="thread-a" />);
      await expect.poll(() => [...watching.keys()]).toEqual(["thread-a"]);
      expect(asks).toBe(1);

      paper = true;
      for (let run = 0; run < 3; run += 1) watching.get("thread-a")?.();
      expect(asks).toBe(1);

      answerFirst(false);
      await expect.poll(paperWorkspace).not.toBeNull();
      expect(asks).toBe(2);
    } finally {
      resetPaperThreadModeForTests();
      setManuscriptClient(null);
    }
  });

  it("retries a failed detection once after five seconds and keeps the last answer", async () => {
    await page.viewport(1280, 800);
    setManuscriptClient(createFixtureManuscriptClient({ compileDelayMs: 0 }));
    let connected = true;
    let asks = 0;
    const watching = watchedDetection(async () => {
      asks += 1;
      if (!connected) throw new Error("not connected");
      return true;
    });

    try {
      await using _screen = await render(<OneThread projectId="project-new" threadId="thread-a" />);
      await expect.poll(paperWorkspace).not.toBeNull();
      await expect.poll(() => watching.size).toBe(1);

      using _timers = fakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      connected = false;
      watching.get("thread-a")?.();
      await expect.poll(() => asks).toBe(2);
      await act(() => vi.advanceTimersByTimeAsync(4_999));
      expect(asks).toBe(2);
      await act(() => vi.advanceTimersByTimeAsync(1));
      await expect.poll(() => asks).toBe(3);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(asks).toBe(3);
      expect(paperWorkspace()).not.toBeNull();

      watching.get("thread-a")?.();
      await expect.poll(() => asks).toBe(4);
    } finally {
      resetPaperThreadModeForTests();
      setManuscriptClient(null);
    }
  });
});
