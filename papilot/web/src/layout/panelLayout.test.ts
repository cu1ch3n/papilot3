import { describe, expect, it } from "vite-plus/test";
import {
  chatTab,
  closeTab,
  defaultLayout,
  detachTab,
  dockGroup,
  dropZone,
  fitFloat,
  frontTab,
  groupZone,
  HISTORY,
  LIBRARY,
  mergeGroup,
  moveTab,
  NEW_TASK,
  openTab,
  parseLayout,
  resetPanelLayout,
  resizeFloat,
  retainTabs,
  SOURCE,
  tabIndex,
  type Layout,
} from "./panelLayout";

const area = { width: 1000, height: 800 };
const describeGroups = (layout: Layout) =>
  layout.groups.map((group) => `${group.dock}:${group.tabs.join(",")}>${group.selected}`);

describe("panelLayout", () => {
  it("docks near container edges and floats elsewhere", () => {
    expect(dropZone({ x: 10, y: 400 }, area)).toBe("left");
    expect(dropZone({ x: 990, y: 400 }, area)).toBe("right");
    expect(dropZone({ x: 500, y: 790 }, area)).toBe("bottom");
    expect(dropZone({ x: 10, y: 790 }, area)).toBe("left");
    expect(dropZone({ x: 500, y: 10 }, area)).toBe("float");
    expect(dropZone({ x: 500, y: 400 }, area)).toBe("float");
    expect(dropZone({ x: -120, y: 400 }, area)).toBe("float");
  });

  it("fits floating panels within the window bounds with minimum sizes", () => {
    expect(fitFloat(undefined, area)).toEqual({ x: 604, y: 56, width: 380, height: 560 });
    expect(fitFloat({ x: 900, y: 700, width: 400, height: 300 }, area)).toEqual({
      x: 600,
      y: 500,
      width: 400,
      height: 300,
    });
    expect(fitFloat({ x: -50, y: -20, width: 100, height: 50 }, area)).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 200,
    });
    expect(fitFloat({ x: 0, y: 0, width: 4000, height: 4000 }, area)).toEqual({
      x: 0,
      y: 0,
      width: 984,
      height: 784,
    });
  });

  it("resizes floating panels from edges and corners while keeping opposite sides fixed", () => {
    const start = { x: 200, y: 100, width: 400, height: 500 };
    expect(resizeFloat(start, "e", 50, 0, area)).toEqual({
      x: 200,
      y: 100,
      width: 450,
      height: 500,
    });
    expect(resizeFloat(start, "w", -50, 0, area)).toEqual({
      x: 150,
      y: 100,
      width: 450,
      height: 500,
    });
    expect(resizeFloat(start, "n", 0, -40, area)).toEqual({
      x: 200,
      y: 60,
      width: 400,
      height: 540,
    });
    expect(resizeFloat(start, "se", 30, 20, area)).toEqual({
      x: 200,
      y: 100,
      width: 430,
      height: 520,
    });
    expect(resizeFloat(start, "nw", 300, 400, area)).toEqual({
      x: 300,
      y: 400,
      width: 300,
      height: 200,
    });
  });

  it("defaults chat on the right and opens subsequent chats in the chat group", () => {
    let layout = defaultLayout(chatTab("a"));
    expect(describeGroups(layout)).toEqual(["right:new,chat:a>chat:a"]);

    layout = openTab(layout, SOURCE);
    expect(describeGroups(layout)).toEqual(["right:new,chat:a,source>source"]);

    layout = detachTab(layout, chatTab("a"), { dock: "left" });
    layout = openTab(layout, chatTab("b"));
    expect(describeGroups(layout)).toEqual([
      "right:new,source>source",
      "left:chat:a,chat:b>chat:b",
    ]);
  });

  it("moves, closes, detaches, docks, merges, retains, and resets groups", () => {
    let layout = openTab(openTab(openTab(defaultLayout(), SOURCE), chatTab("a")), chatTab("b"));
    layout = moveTab(layout, chatTab("a"), layout.groups[0]!.id, 1);
    expect(describeGroups(layout)).toEqual(["right:new,chat:a,source,chat:b>chat:a"]);
    expect(describeGroups(closeTab(layout, chatTab("a")))).toEqual([
      "right:new,source,chat:b>source",
    ]);
    expect(closeTab(layout, NEW_TASK)).toBe(layout);

    layout = detachTab(layout, chatTab("b"), { dock: "bottom" });
    expect(describeGroups(layout)).toEqual([
      "right:new,chat:a,source>chat:a",
      "bottom:chat:b>chat:b",
    ]);

    const dockedFloat = dockGroup(layout, layout.groups[1]!.id, "float", {
      x: 40,
      y: 60,
      width: 360,
      height: 440,
    });
    expect(dockedFloat.groups[1]?.dock).toBe("float");

    const merged = mergeGroup(dockedFloat, dockedFloat.groups[1]!.id);
    expect(describeGroups(merged)).toEqual(["right:new,chat:a,source,chat:b>chat:b"]);

    const withPlaceholders = openTab(openTab(dockedFloat, LIBRARY), HISTORY);
    const reset = resetPanelLayout(
      { ...withPlaceholders, sizes: { left: 320, right: 410, bottom: 260 }, hidden: true },
      chatTab("a"),
    );
    expect(reset.hidden).toBe(false);
    expect(reset.sizes).toEqual({});
    expect(reset.groups).toHaveLength(1);
    expect(reset.groups[0]?.dock).toBe("right");
    expect(reset.groups[0]?.selected).toBe(chatTab("a"));

    const retained = retainTabs(merged, (tab) => tab !== chatTab("b"));
    expect(describeGroups(retained)).toEqual(["right:new,chat:a,source>source"]);
  });

  it("validates saved layouts and computes groupZone, tabIndex, and frontTab", () => {
    expect(parseLayout("not json")).toBeNull();
    expect(parseLayout(null)).toBeNull();

    const parsed = parseLayout(
      JSON.stringify({
        groups: [
          { id: "g1", dock: "left", tabs: ["source", "source", 7], selected: "missing" },
          { id: "g1", dock: "right", tabs: ["chat:a"] },
          { id: "g2", dock: "invalid", tabs: ["chat:b"] },
          {
            id: "g3",
            dock: "float",
            tabs: ["chat:c"],
            selected: "chat:c",
            float: { x: 1, y: 2, width: 3 },
          },
        ],
        sizes: { left: 420, right: -1, bottom: "tall" },
        hidden: true,
      }),
    );
    expect(parsed).toEqual({
      groups: [
        { id: "g1", dock: "left", tabs: ["new", "source"], selected: "source" },
        { id: "g3", dock: "float", tabs: ["chat:c"], selected: "chat:c" },
      ],
      sizes: { left: 420 },
      hidden: true,
    });

    const body = { x: 0, y: 0, width: 300, height: 600 };
    expect(groupZone({ x: 150, y: 200 }, body, "right")).toBe("join");
    expect(groupZone({ x: 150, y: 500 }, body, "left")).toBe("split");
    expect(groupZone({ x: 280, y: 100 }, { x: 0, y: 0, width: 300, height: 200 }, "bottom")).toBe(
      "split",
    );
    expect(groupZone({ x: 150, y: 590 }, body, "float")).toBe("join");

    const strip = [
      { x: 0, width: 80 },
      { x: 80, width: 100 },
    ];
    expect(tabIndex(10, strip)).toBe(0);
    expect(tabIndex(60, strip)).toBe(1);
    expect(tabIndex(400, strip)).toBe(2);

    const group = {
      id: "g1",
      dock: "right" as const,
      tabs: [NEW_TASK, chatTab("a"), SOURCE, chatTab("b")],
      selected: SOURCE,
    };
    expect(frontTab(group, (tab) => tab !== SOURCE)).toBe(chatTab("a"));
    expect(frontTab(group, () => false)).toBeUndefined();
  });
});
