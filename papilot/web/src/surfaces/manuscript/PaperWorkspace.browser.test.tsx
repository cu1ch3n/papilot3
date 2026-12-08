import "../../testStyles.css";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../../../apps/web/test/render";
import { createFixtureManuscriptClient } from "../../client/fixtureManuscriptClient";
import { PaperWorkspaceLayout } from "./PaperWorkspaceLayout";

function makeTarget() {
  return {
    kind: "server" as const,
    threadRef: {
      environmentId: EnvironmentId.make("env-test"),
      threadId: ThreadId.make("thread-paper-1"),
    },
  };
}

describe("PaperWorkspaceLayout", () => {
  it("supports tool rail keyboard shortcuts, Space hand-hold, Escape reset, and undo/redo", async () => {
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

    // Deleting an annotation and undoing/redoing via Cmd/Ctrl+Z and Cmd/Ctrl+Shift+Z.
    const existingTag = screen.container.querySelector(
      '[data-annotation-tag="fixture-note-1"]',
    ) as HTMLElement | null;
    if (existingTag) {
      await userEvent.click(existingTag);
      await userEvent.click(screen.getByRole("button", { name: "Delete note" }));
      expect(client.listAnnotations("project-paper-1")).toHaveLength(0);

      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true }),
      );
      await expect.poll(() => client.listAnnotations("project-paper-1").length).toBe(1);

      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          code: "KeyZ",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
      await expect.poll(() => client.listAnnotations("project-paper-1").length).toBe(0);
    }
  });

  it("docks panels right, left, bottom, floating, fills window, hides panels, and resets layout", async () => {
    await page.viewport(1280, 800);
    const storageKey = "papilot:test:panels:docking";
    window.localStorage.removeItem(storageKey);
    const client = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const container = document.createElement("div");
    container.style.width = "1280px";
    container.style.height = "800px";

    await using screen = await render(
      <PaperWorkspaceLayout
        chat={<div data-testid="docked-chat">Docked chat content</div>}
        target={makeTarget()}
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Sharpen the opening claim"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    // Default: chat is docked on the right.
    const initialGroup = () => screen.container.querySelector("[data-group]") as HTMLElement | null;
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("right");
    await expect.element(screen.getByTestId("docked-chat")).toBeVisible();

    const openPositionMenu = async () => {
      const trigger = screen.container.querySelector(
        'button[aria-label^="Panel position:"]',
      ) as HTMLElement;
      expect(trigger).not.toBeNull();
      await userEvent.click(trigger);
    };

    // Move to bottom dock.
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Dock at the bottom" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("bottom");

    // Move to left dock.
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Dock on the left" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("left");

    // Float over the page.
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Float over the page" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("float");
    expect(screen.container.querySelector("[data-float-group]")).not.toBeNull();

    // Fill the window.
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Fill the window" }));
    await expect.poll(() => initialGroup()?.dataset.filled).toBe("true");
    await expect.element(screen.getByRole("button", { name: "Show PDF" })).toBeVisible();

    // Hide panels via menu.
    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Hide panels" }));
    await expect
      .poll(() =>
        screen.container.querySelector(".papilot-panel-layout")?.getAttribute("data-hidden"),
      )
      .toBe("true");

    // Re-show panels from top bar toggle, then reset panel layout.
    await userEvent.click(screen.getByRole("button", { name: "Show panels" }));
    await expect
      .poll(() =>
        screen.container.querySelector(".papilot-panel-layout")?.getAttribute("data-hidden"),
      )
      .toBeNull();

    await openPositionMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Reset panel layout" }));
    await expect.poll(() => initialGroup()?.dataset.dock).toBe("right");

    const saved = window.localStorage.getItem(storageKey);
    expect(saved).not.toBeNull();
    expect(JSON.parse(saved!).groups[0].dock).toBe("right");
  });

  it("renders bottom tool capsule and PDF/Chat switch on phone viewports", async () => {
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
        projectId={ProjectId.make("project-paper-1")}
        threadTitle="Sharpen the opening claim"
        client={client}
        storageKey={storageKey}
      />,
      { container },
    );

    const rail = screen.container.querySelector(".papilot-pdf-rail") as HTMLElement;
    expect(rail).not.toBeNull();
    expect(rail.getAttribute("aria-orientation")).toBe("horizontal");
    expect(rail.getAttribute("data-collapsed")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Collapse marking tools" }));
    expect(rail.getAttribute("data-collapsed")).toBe("true");

    await userEvent.click(screen.getByRole("button", { name: "Chat" }));
    await expect.element(screen.getByTestId("docked-chat")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "PDF" }).first());
    expect(
      screen.container
        .querySelector("[data-papilot-workspace]")
        ?.getAttribute("data-mobile-surface"),
    ).toBe("pdf");
  });
});
