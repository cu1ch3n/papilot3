export type Dock = "right" | "left" | "bottom" | "float";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Group {
  readonly id: string;
  readonly dock: Dock;
  readonly tabs: ReadonlyArray<string>;
  readonly selected: string;
  readonly float?: Rect | undefined;
}

export interface PanelSizes {
  readonly left?: number | undefined;
  readonly right?: number | undefined;
  readonly bottom?: number | undefined;
}

export interface Layout {
  readonly groups: ReadonlyArray<Group>;
  readonly sizes: PanelSizes;
  readonly hidden?: boolean | undefined;
}

export const DOCKS: ReadonlyArray<Dock> = ["right", "left", "bottom", "float"];
export const NEW_TASK = "new";
export const SOURCE = "source";
export const LIBRARY = "library";
export const HISTORY = "history";

export const chatTab = (threadId: string): string => `chat:${threadId}`;
export const chatTask = (tab: string): string | null =>
  tab.startsWith("chat:") ? tab.slice(5) : null;

export const MIN_WIDTH = 300;
export const MIN_HEIGHT = 200;
export const MAIN_WIDTH = 360;
export const MAIN_HEIGHT = 200;
export const EDGE = 56;
const SPLIT = 0.35;

export function defaultLayout(initialChatTab?: string): Layout {
  const tabs = initialChatTab ? [NEW_TASK, initialChatTab] : [NEW_TASK];
  return {
    groups: [
      {
        id: "g1",
        dock: "right",
        tabs,
        selected: initialChatTab ?? NEW_TASK,
      },
    ],
    sizes: {},
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(value, Math.max(min, max))));
}

function isRect(value: unknown): value is Rect {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.x === "number" &&
    Number.isFinite(record.x) &&
    typeof record.y === "number" &&
    Number.isFinite(record.y) &&
    typeof record.width === "number" &&
    Number.isFinite(record.width) &&
    typeof record.height === "number" &&
    Number.isFinite(record.height)
  );
}

function parseSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function nextId(layout: Layout): string {
  let n = layout.groups.length + 1;
  while (layout.groups.some((group) => group.id === `g${n}`)) n += 1;
  return `g${n}`;
}

export function parseLayout(value: string | null): Layout | null {
  if (!value) return null;
  try {
    const saved = JSON.parse(value) as Partial<Layout> | null;
    if (!saved || !Array.isArray(saved.groups)) return null;
    const seen = new Set<string>();
    const ids = new Set<string>();
    const groups: Group[] = [];
    for (const raw of saved.groups) {
      if (
        !raw ||
        typeof raw.id !== "string" ||
        !raw.id ||
        ids.has(raw.id) ||
        !DOCKS.includes(raw.dock) ||
        !Array.isArray(raw.tabs)
      ) {
        continue;
      }
      const tabs: string[] = [];
      for (const tab of raw.tabs) {
        if (typeof tab === "string" && tab.length > 0 && !seen.has(tab)) {
          seen.add(tab);
          tabs.push(tab);
        }
      }
      if (tabs.length === 0) continue;
      ids.add(raw.id);
      const selected = tabs.includes(raw.selected) ? raw.selected : tabs[0]!;
      groups.push({
        id: raw.id,
        dock: raw.dock,
        tabs,
        selected,
        ...(isRect(raw.float) ? { float: raw.float } : {}),
      });
    }
    const rawSizes =
      saved.sizes && typeof saved.sizes === "object"
        ? (saved.sizes as Record<string, unknown>)
        : {};
    const left = parseSize(rawSizes.left);
    const right = parseSize(rawSizes.right);
    const bottom = parseSize(rawSizes.bottom);
    return normalize({
      groups,
      sizes: {
        ...(left !== undefined ? { left } : {}),
        ...(right !== undefined ? { right } : {}),
        ...(bottom !== undefined ? { bottom } : {}),
      },
      ...(saved.hidden === true ? { hidden: true } : {}),
    });
  } catch {
    return null;
  }
}

export function normalize(layout: Layout): Layout {
  const seen = new Set<string>();
  let groups: Group[] = [];
  for (const group of layout.groups) {
    const tabs: string[] = [];
    for (const tab of group.tabs) {
      if (!seen.has(tab)) {
        seen.add(tab);
        tabs.push(tab);
      }
    }
    if (tabs.length === 0) continue;
    const selected = tabs.includes(group.selected) ? group.selected : tabs[tabs.length - 1]!;
    groups.push({
      ...group,
      tabs,
      selected,
    });
  }
  if (!seen.has(NEW_TASK)) {
    if (groups.length > 0) {
      groups = groups.map((group, index) =>
        index === 0 ? { ...group, tabs: [NEW_TASK, ...group.tabs] } : group,
      );
    } else {
      groups = [...defaultLayout().groups];
    }
  }
  return { ...layout, groups };
}

export function groupOf(layout: Layout, tab: string): Group | undefined {
  return layout.groups.find((group) => group.tabs.includes(tab));
}

export function frontTab(group: Group, isOpen: (tab: string) => boolean): string | undefined {
  if (isOpen(group.selected)) return group.selected;
  const at = group.tabs.indexOf(group.selected);
  for (let step = 1; step < group.tabs.length; step += 1) {
    for (const index of [at - step, at + step]) {
      const candidate = group.tabs[index];
      if (candidate !== undefined && isOpen(candidate)) {
        return candidate;
      }
    }
  }
  return group.tabs.find(isOpen);
}

export function openTab(layout: Layout, tab: string, front = true): Layout {
  const held = groupOf(layout, tab);
  if (held) return front ? selectTab(layout, held.id, tab) : layout;
  const isChat = chatTask(tab) !== null;
  const home =
    (isChat &&
      layout.groups.find((group) => group.tabs.some((other) => chatTask(other) !== null))) ||
    groupOf(layout, NEW_TASK) ||
    layout.groups[0];
  if (!home) {
    return normalize({
      ...layout,
      groups: [{ id: nextId(layout), dock: "right", tabs: [tab], selected: tab }],
    });
  }
  return {
    ...layout,
    groups: layout.groups.map((group) =>
      group === home
        ? { ...group, tabs: [...group.tabs, tab], selected: front ? tab : group.selected }
        : group,
    ),
  };
}

export function selectTab(layout: Layout, groupId: string, tab: string): Layout {
  return {
    ...layout,
    groups: layout.groups.map((group) =>
      group.id === groupId && group.tabs.includes(tab) ? { ...group, selected: tab } : group,
    ),
  };
}

function withoutTab(group: Group, tab: string): Group {
  const index = group.tabs.indexOf(tab);
  if (index < 0) return group;
  const tabs = group.tabs.filter((other) => other !== tab);
  const fallback = tabs[Math.min(index, tabs.length - 1)] ?? "";
  return {
    ...group,
    tabs,
    selected: group.selected === tab ? fallback : group.selected,
  };
}

export function closeTab(layout: Layout, tab: string): Layout {
  if (tab === NEW_TASK) return layout;
  return normalize({
    ...layout,
    groups: layout.groups.map((group) => withoutTab(group, tab)),
  });
}

export function moveTab(layout: Layout, tab: string, groupId: string, index?: number): Layout {
  const target = layout.groups.find((group) => group.id === groupId);
  if (!target) return layout;
  const groups = layout.groups.map((group) => {
    if (group.id !== groupId) return withoutTab(group, tab);
    const tabs = group.tabs.filter((other) => other !== tab);
    const from = group.tabs.indexOf(tab);
    const at =
      index === undefined
        ? tabs.length
        : Math.max(0, Math.min(tabs.length, from >= 0 && from < index ? index - 1 : index));
    return {
      ...group,
      tabs: [...tabs.slice(0, at), tab, ...tabs.slice(at)],
      selected: tab,
    };
  });
  return normalize({ ...layout, groups });
}

export function detachTab(
  layout: Layout,
  tab: string,
  where: { readonly nextTo: string } | { readonly dock: Dock; readonly float?: Rect | undefined },
): Layout {
  const source = groupOf(layout, tab);
  if (!source) return layout;
  const anchor =
    "nextTo" in where ? layout.groups.find((group) => group.id === where.nextTo) : undefined;
  if (
    source.tabs.length === 1 &&
    (anchor === source || ("dock" in where && where.dock === source.dock && where.dock !== "float"))
  ) {
    return layout;
  }
  const dock: Dock = anchor
    ? anchor.dock === "float"
      ? "right"
      : anchor.dock
    : "dock" in where
      ? where.dock
      : "right";
  const group: Group = {
    id: nextId(layout),
    dock,
    tabs: [tab],
    selected: tab,
    ...("dock" in where && where.float ? { float: where.float } : {}),
  };
  const groups = layout.groups.map((other) => (other === source ? withoutTab(other, tab) : other));
  const after = anchor ? groups.findIndex((other) => other.id === anchor.id) : -1;
  groups.splice(after >= 0 ? after + 1 : groups.length, 0, group);
  return normalize({ ...layout, groups });
}

export function dockGroup(
  layout: Layout,
  groupId: string,
  dock: Dock,
  float?: Rect,
  away: ReadonlyArray<string> = [],
): Layout {
  if (dock !== "float" && layout.groups.find((group) => group.id === groupId)?.dock === dock) {
    return layout;
  }
  const existing =
    dock === "float"
      ? undefined
      : layout.groups.find(
          (group) => group.dock === dock && group.id !== groupId && !away.includes(group.id),
        );
  if (existing) {
    return mergeGroup(layout, groupId, existing.id);
  }
  return {
    ...layout,
    groups: layout.groups.map((group) =>
      group.id === groupId
        ? {
            ...group,
            dock,
            ...(float ? { float } : {}),
          }
        : group,
    ),
  };
}

export function mergeGroup(layout: Layout, groupId: string, into?: string): Layout {
  const index = layout.groups.findIndex((group) => group.id === groupId);
  const source = layout.groups[index];
  if (!source) return layout;
  const target =
    (into ? layout.groups.find((group) => group.id === into && group.id !== groupId) : undefined) ??
    layout.groups
      .slice(0, index)
      .reverse()
      .find((group) => group.dock === source.dock) ??
    layout.groups.find((group) => group.id !== groupId);
  if (!target) return layout;
  return normalize({
    ...layout,
    groups: layout.groups
      .filter((group) => group !== source)
      .map((group) =>
        group === target
          ? {
              ...group,
              tabs: [...group.tabs, ...source.tabs],
              selected: source.selected,
            }
          : group,
      ),
  });
}

export function retainTabs(layout: Layout, keep: (tab: string) => boolean): Layout {
  if (layout.groups.every((group) => group.tabs.every(keep))) return layout;
  return normalize({
    ...layout,
    groups: layout.groups.map((group) => ({
      ...group,
      tabs: group.tabs.filter(keep),
    })),
  });
}

export function resetPanelLayout(layout: Layout, preferredTab?: string): Layout {
  const allTabs = [
    NEW_TASK,
    ...layout.groups.flatMap((group) => group.tabs).filter((tab) => tab !== NEW_TASK),
  ];
  const uniqueTabs = Array.from(new Set(allTabs));
  const selected =
    preferredTab && uniqueTabs.includes(preferredTab)
      ? preferredTab
      : (uniqueTabs.find((tab) => chatTask(tab) !== null) ?? NEW_TASK);
  return normalize({
    groups: [{ id: "g1", dock: "right", tabs: uniqueTabs, selected }],
    sizes: {},
    hidden: false,
  });
}

export function fitFloat(
  rect: Rect | undefined,
  area: { readonly width: number; readonly height: number },
): Rect {
  const width = clamp(rect?.width ?? 380, MIN_WIDTH, area.width - 16);
  const height = clamp(
    rect?.height ?? Math.min(560, area.height - 72),
    MIN_HEIGHT,
    area.height - 16,
  );
  const x = clamp(rect?.x ?? area.width - width - 16, 0, area.width - width);
  const y = clamp(rect?.y ?? 56, 0, area.height - height);
  return { x, y, width, height };
}

export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export const EDGES: ReadonlyArray<Edge> = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

export function resizeFloat(
  start: Rect,
  edge: Edge,
  dx: number,
  dy: number,
  area: { readonly width: number; readonly height: number },
): Rect {
  let { x, y, width, height } = start;
  if (edge.includes("e")) {
    width = clamp(start.width + dx, MIN_WIDTH, area.width - start.x);
  }
  if (edge.includes("w")) {
    const right = start.x + start.width;
    width = clamp(start.width - dx, MIN_WIDTH, right);
    x = right - width;
  }
  if (edge.includes("s")) {
    height = clamp(start.height + dy, MIN_HEIGHT, area.height - start.y);
  }
  if (edge.includes("n")) {
    const bottom = start.y + start.height;
    height = clamp(start.height - dy, MIN_HEIGHT, bottom);
    y = bottom - height;
  }
  return { x, y, width, height };
}

export function dropZone(
  point: { readonly x: number; readonly y: number },
  area: { readonly width: number; readonly height: number },
): Dock {
  if (point.x < 0 || point.y < 0 || point.x > area.width || point.y > area.height) {
    return "float";
  }
  if (point.x < EDGE) return "left";
  if (point.x > area.width - EDGE) return "right";
  if (point.y > area.height - EDGE) return "bottom";
  return "float";
}

export function groupZone(
  point: { readonly x: number; readonly y: number },
  body: Rect,
  dock: Dock,
): "join" | "split" {
  if (dock === "float") return "join";
  return dock === "bottom"
    ? point.x > body.x + body.width * (1 - SPLIT)
      ? "split"
      : "join"
    : point.y > body.y + body.height * (1 - SPLIT)
      ? "split"
      : "join";
}

export function tabIndex(
  x: number,
  tabs: ReadonlyArray<{ readonly x: number; readonly width: number }>,
): number {
  const index = tabs.findIndex((tab) => x < tab.x + tab.width / 2);
  return index < 0 ? tabs.length : index;
}
