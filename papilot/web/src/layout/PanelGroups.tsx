import { useGT } from "gt-react";
import {
  CheckIcon,
  Columns2Icon,
  EyeOffIcon,
  Maximize2Icon,
  PanelBottomIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PictureInPicture2Icon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  closeTab,
  defaultLayout,
  detachTab,
  dockGroup,
  DOCKS,
  dropZone,
  EDGES,
  fitFloat,
  frontTab,
  groupOf,
  groupZone,
  MAIN_HEIGHT,
  MAIN_WIDTH,
  mergeGroup,
  MIN_HEIGHT,
  MIN_WIDTH,
  moveTab,
  NEW_TASK,
  openTab,
  parseLayout,
  resetPanelLayout,
  resizeFloat,
  retainTabs,
  selectTab,
  tabIndex,
  type Dock,
  type Edge,
  type Group,
  type Layout,
  type Rect,
} from "./panelLayout";

export interface PanelTab {
  readonly id: string;
  readonly label: string;
  readonly tooltip?: string | undefined;
  readonly icon: ReactNode;
  readonly badge?: ReactNode;
  readonly onClose?: (() => void) | undefined;
  readonly closeLabel?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly keep?: boolean | undefined;
  readonly content: ReactNode;
}

export const PANEL_LAYOUT_STORAGE_KEY = "papilot:panels";
const STEP = 24;

function readSavedLayout(storageKey: string, initialChatTab?: string): Layout {
  if (typeof window === "undefined") return defaultLayout(initialChatTab);
  try {
    return parseLayout(window.localStorage.getItem(storageKey)) ?? defaultLayout(initialChatTab);
  } catch {
    return defaultLayout(initialChatTab);
  }
}

export interface PanelLayoutController {
  readonly layout: Layout;
  readonly update: (change: (current: Layout) => Layout) => void;
  readonly filled: string | null;
  readonly setFilled: (groupId: string | null) => void;
  readonly active: string;
  readonly setActive: (tabId: string) => void;
  readonly hidden: boolean;
  readonly setHidden: (hidden: boolean) => void;
  readonly reveal: (
    tabId: string,
    options?: {
      readonly fill?: boolean;
      readonly show?: boolean;
      readonly preserveHidden?: boolean;
    },
  ) => void;
  readonly place: (tabId: string) => void;
  readonly close: (tabId: string) => void;
  readonly retain: (keep: (tab: string) => boolean) => void;
  readonly reset: (preferredTab?: string) => void;
  readonly dockTabGroup: (groupId: string, target: Dock | "fill") => void;
}

export function usePanelLayout(options?: {
  readonly storageKey?: string;
  readonly initialChatTab?: string;
  readonly initialTabs?: ReadonlyArray<string>;
}): PanelLayoutController {
  const storageKey = options?.storageKey ?? PANEL_LAYOUT_STORAGE_KEY;
  const initialChatTab = options?.initialChatTab;
  const initialTabs = options?.initialTabs;
  const [layout, setLayout] = useState<Layout>(() => {
    let base = readSavedLayout(storageKey, initialChatTab);
    if (initialTabs) {
      for (const tabId of initialTabs) {
        if (!groupOf(base, tabId)) {
          base = openTab(base, tabId, false);
        }
      }
    }
    return base;
  });
  const [filledId, setFilled] = useState<string | null>(null);
  const [active, setActive] = useState<string>(() => initialChatTab ?? NEW_TASK);
  const layoutRef = useRef(layout);

  useLayoutEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  const filled = filledId && layout.groups.some((group) => group.id === filledId) ? filledId : null;

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(layout));
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [layout, storageKey]);

  const update = useCallback((change: (current: Layout) => Layout) => {
    const next = change(layoutRef.current);
    if (next === layoutRef.current) return;
    layoutRef.current = next;
    setLayout(next);
  }, []);

  const reveal = useCallback(
    (
      tabId: string,
      revealOptions?: {
        readonly fill?: boolean;
        readonly show?: boolean;
        readonly preserveHidden?: boolean;
      },
    ) => {
      const show = revealOptions?.preserveHidden
        ? !layoutRef.current.hidden
        : (revealOptions?.show ?? true);
      const fill = revealOptions?.fill ?? false;
      setActive(tabId);
      const opened = openTab(layoutRef.current, tabId);
      const next = show ? { ...opened, hidden: false } : opened;
      layoutRef.current = next;
      setLayout(next);
      if (!show) return;
      const targetGroupId = groupOf(next, tabId)?.id ?? null;
      if (fill) {
        setFilled(targetGroupId);
      } else {
        setFilled((current) => (current && targetGroupId !== current ? null : current));
      }
    },
    [],
  );

  const place = useCallback(
    (tabId: string) => {
      update((current) => openTab(current, tabId, false));
    },
    [update],
  );

  const close = useCallback(
    (tabId: string) => {
      update((current) => closeTab(current, tabId));
    },
    [update],
  );

  const retain = useCallback(
    (keep: (tab: string) => boolean) => {
      update((current) => retainTabs(current, keep));
    },
    [update],
  );

  const setHidden = useCallback(
    (hidden: boolean) => {
      if (hidden) setFilled(null);
      update((current) => ({ ...current, hidden }));
    },
    [update],
  );

  const reset = useCallback(
    (preferredTab?: string) => {
      setFilled(null);
      const targetTab = preferredTab ?? initialChatTab ?? NEW_TASK;
      setActive(targetTab);
      update((current) => resetPanelLayout(current, targetTab));
    },
    [initialChatTab, update],
  );

  const dockTabGroup = useCallback(
    (groupId: string, target: Dock | "fill") => {
      if (target === "fill") {
        setFilled(groupId);
        update((current) => ({ ...current, hidden: false }));
        return;
      }
      setFilled((current) => (current === groupId ? null : current));
      update((current) => ({ ...dockGroup(current, groupId, target), hidden: false }));
    },
    [update],
  );

  return {
    layout,
    update,
    filled,
    setFilled,
    active,
    setActive,
    hidden: Boolean(layout.hidden),
    setHidden,
    reveal,
    place,
    close,
    retain,
    reset,
    dockTabGroup,
  };
}

type DragTarget =
  | { readonly kind: "tabs"; readonly group: string; readonly index: number; readonly rect: Rect }
  | { readonly kind: "join" | "split"; readonly group: string; readonly rect: Rect }
  | { readonly kind: "dock"; readonly dock: Dock; readonly rect: Rect }
  | { readonly kind: "float"; readonly rect: Rect };

type DragSubject =
  | { readonly tab: string; readonly group: string }
  | { readonly group: string; readonly tab?: undefined };

function boxOf(element: Element): Rect {
  const r = element.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function inside(point: { readonly x: number; readonly y: number }, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(value, Math.max(min, max))));
}

function tabDomId(base: string, tab: string): string {
  return `${base}-${tab.replace(/[^\w-]/g, "_")}`;
}

function DockIcon({ position }: { readonly position: Dock | "fill" }) {
  if (position === "left") return <PanelLeftIcon className="size-4" />;
  if (position === "bottom") return <PanelBottomIcon className="size-4" />;
  if (position === "float") return <PictureInPicture2Icon className="size-4" />;
  if (position === "fill") return <Maximize2Icon className="size-4" />;
  return <PanelRightIcon className="size-4" />;
}

export function PanelGroups(props: {
  readonly panels: PanelLayoutController;
  readonly tabs: ReadonlyArray<PanelTab>;
  readonly enabled: boolean;
  readonly middle: ReactNode;
  readonly lead?: ReactNode;
  readonly label: string;
  readonly show?: string | undefined;
  readonly forceShow?: boolean | undefined;
  readonly singlePane?: "middle" | "panel" | undefined;
  readonly className?: string | undefined;
  readonly onResize?: (() => void) | undefined;
}) {
  const gt = useGT();
  const {
    panels,
    tabs,
    enabled,
    middle,
    lead,
    label,
    show,
    forceShow,
    singlePane,
    className,
    onResize,
  } = props;
  const { layout, update, filled, place } = panels;
  const uid = useId().replace(/:/g, "");
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));

  const shown = layout.groups
    .map((group) => {
      const here = group.tabs.filter((tab) => byId.has(tab));
      const own = [
        ...here.filter((tab) => byId.get(tab)?.pinned),
        ...here.filter((tab) => !byId.get(tab)?.pinned),
      ];
      return {
        group,
        own,
        selected: frontTab(group, (tab) => byId.has(tab)) ?? own[0] ?? NEW_TASK,
      };
    })
    .filter((entry) => entry.own.length > 0);

  const missingKey = tabs
    .filter((tab) => !groupOf(layout, tab.id))
    .map((tab) => tab.id)
    .join(",");

  useEffect(() => {
    if (!missingKey) return;
    for (const tabId of missingKey.split(",")) {
      if (tabId) place(tabId);
    }
  }, [missingKey, place]);

  const areaRef = useRef<HTMLDivElement>(null);
  const middleBoxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1200, height: 800, left: 0, top: 0 });
  const [view, setView] = useState(() => ({
    width: typeof window === "undefined" ? 1280 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight,
  }));

  useEffect(() => {
    const onWindowResize = () => setView({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, []);

  useLayoutEffect(() => {
    const element = areaRef.current;
    if (!element) return;
    const measure = () => {
      const box = element.getBoundingClientRect();
      setSize({
        width: Math.round(box.width),
        height: Math.round(box.height),
        left: Math.round(box.left),
        top: Math.round(box.top),
      });
    };
    measure();
    return observeResize(element, measure);
  }, []);

  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (!announcement) return;
    const timer = setTimeout(() => setAnnouncement(""), 1000);
    return () => clearTimeout(timer);
  }, [announcement]);

  const whereLabel: Record<Dock | "fill", string> = {
    right: gt`Docked on the right`,
    left: gt`Docked on the left`,
    bottom: gt`Docked at the bottom`,
    float: gt`Floating over the page`,
    fill: gt`Filling the window`,
  };
  const actionLabel: Record<Dock | "fill", string> = {
    right: gt`Dock on the right`,
    left: gt`Dock on the left`,
    bottom: gt`Dock at the bottom`,
    float: gt`Float over the page`,
    fill: gt`Fill the window`,
  };

  const docked = (dock: Dock) => shown.filter((entry) => entry.group.dock === dock);
  const left = docked("left");
  const right = docked("right");
  const bottom = docked("bottom");
  const floating = docked("float");
  const hidden = Boolean(layout.hidden) && !forceShow && show === undefined;

  const fallbackWidth = clamp(size.width * 0.32, 320, 420);
  const sideWidth = (side: "left" | "right"): number => {
    const other = side === "left" ? right : left;
    const otherWidth = other.length > 0 ? MIN_WIDTH : 0;
    return clamp(
      layout.sizes[side] ?? fallbackWidth,
      MIN_WIDTH,
      size.width - MAIN_WIDTH - otherWidth,
    );
  };
  const leftWidth = left.length > 0 && !hidden ? sideWidth("left") : 0;
  const rightWidth = right.length > 0 && !hidden ? sideWidth("right") : 0;
  const bottomDefault = enabled ? Math.min(size.height * 0.4, 300) : size.height * 0.45;
  const bottomHeight =
    (enabled ? bottom.length > 0 : tabs.length > 0) && !hidden
      ? clamp(layout.sizes.bottom ?? bottomDefault, MIN_HEIGHT, size.height - MAIN_HEIGHT)
      : 0;

  const tracks = {
    ...(leftWidth > 0
      ? {
          "--papilot-left-width": `clamp(${MIN_WIDTH}px, ${layout.sizes.left ?? fallbackWidth}px, calc(100% - ${MAIN_WIDTH + (rightWidth > 0 ? MIN_WIDTH : 0)}px))`,
        }
      : {}),
    ...(rightWidth > 0
      ? {
          "--papilot-right-width": `clamp(${MIN_WIDTH}px, ${layout.sizes.right ?? fallbackWidth}px, calc(100% - ${MAIN_WIDTH}px${leftWidth > 0 ? " - var(--papilot-left-width)" : ""}))`,
        }
      : {}),
    ...(bottomHeight > 0
      ? {
          "--papilot-bottom-height": `clamp(${MIN_HEIGHT}px, ${layout.sizes.bottom ?? bottomDefault}px, calc(100% - ${MAIN_HEIGHT}px))`,
        }
      : {}),
  } as CSSProperties;

  const arrangement = JSON.stringify([
    leftWidth > 0,
    rightWidth > 0,
    bottomHeight > 0,
    layout.sizes,
    hidden,
    Boolean(filled),
  ]);
  const lastArrangementRef = useRef(arrangement);
  const onResizeRef = useRef(onResize);
  useLayoutEffect(() => {
    onResizeRef.current = onResize;
  });
  useEffect(() => {
    if (enabled && lastArrangementRef.current !== arrangement) {
      lastArrangementRef.current = arrangement;
      onResizeRef.current?.();
    }
  }, [arrangement, enabled]);

  // Stable DOM hosts per tab ID so moving a tab between dock groups never unmounts ChatView.
  const [paneHosts, setPaneHosts] = useState<ReadonlyMap<string, HTMLDivElement>>(() => new Map());
  const bodiesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const hostsRef = useRef<Map<string, HTMLDivElement> | null>(null);

  const groupFor = new Map<string, string>();
  const frontSet = new Set<string>();
  for (const entry of shown) {
    for (const tab of entry.own) groupFor.set(tab, entry.group.id);
    frontSet.add(entry.selected);
  }
  const single = enabled
    ? null
    : show && byId.has(show)
      ? show
      : byId.has(panels.active)
        ? panels.active
        : (shown[0]?.selected ?? null);

  const mountedTabs = tabs.filter(
    (tab) => tab.keep || (enabled ? frontSet.has(tab.id) : tab.id === single),
  );
  const mountedKey = mountedTabs.map((tab) => tab.id).join(",");

  useLayoutEffect(() => {
    let changed = false;
    let hosts = hostsRef.current;
    if (hosts === null) {
      hosts = new Map();
      hostsRef.current = hosts;
    }
    for (const tab of mountedTabs) {
      if (!hosts.has(tab.id)) {
        const host = document.createElement("div");
        host.className = "papilot-panel-pane";
        host.hidden = true;
        document.body.append(host);
        hosts.set(tab.id, host);
        changed = true;
      }
    }
    for (const [id, host] of hosts) {
      if (!byId.has(id)) {
        host.remove();
        hosts.delete(id);
        changed = true;
      }
    }
    if (changed) {
      setPaneHosts(new Map(hosts));
    }

    for (const tab of mountedTabs) {
      const host = hosts.get(tab.id);
      if (!host) continue;
      const groupId = enabled ? groupFor.get(tab.id) : "single";
      const body = groupId ? bodiesRef.current.get(groupId) : undefined;
      host.id = tabDomId(`${uid}-pane`, tab.id);
      host.setAttribute("role", "tabpanel");
      host.dataset.pane = tab.id;
      host.setAttribute("aria-labelledby", tabDomId(`${uid}-tab`, tab.id));
      const place = body?.isConnected ? body : document.body;
      if (host.parentNode !== place) {
        if ("moveBefore" in place && host.isConnected) {
          try {
            (
              place as HTMLElement & { moveBefore: (node: Node, child: Node | null) => void }
            ).moveBefore(host, null);
          } catch {
            place.append(host);
          }
        } else {
          place.append(host);
        }
      }
      host.hidden = place !== body || (enabled ? !frontSet.has(tab.id) : tab.id !== single);
    }

    const shownNow = new Set(mountedTabs.map((tab) => tab.id));
    for (const [id, host] of hosts) {
      if (!shownNow.has(id)) {
        host.hidden = true;
        if (!host.isConnected) {
          document.body.append(host);
        }
      }
    }
  });

  useEffect(() => {
    return () => {
      const hosts = hostsRef.current;
      if (!hosts) return;
      for (const host of hosts.values()) {
        host.remove();
      }
      hosts.clear();
    };
  }, [hostsRef]);

  const [drag, setDrag] = useState<{
    readonly subject: DragSubject;
    readonly target: DragTarget | null;
  } | null>(null);
  const dragRef = useRef(drag);
  const movingRef = useRef<{
    subject: DragSubject;
    pointer: number;
    element: Element;
    x: number;
    y: number;
    dx: number;
    dy: number;
    started: boolean;
  } | null>(null);
  const movedRef = useRef(false);
  const dragAbortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    dragRef.current = drag;
  });

  const cancelMove = useCallback(() => {
    const move = movingRef.current;
    if (move?.element.hasPointerCapture(move.pointer)) {
      move.element.releasePointerCapture(move.pointer);
    }
    movingRef.current = null;
    dragAbortRef.current?.abort();
    dragAbortRef.current = null;
    setDrag(null);
    document.body.classList.remove("papilot-resizing", "papilot-moving-panel");
    setTimeout(() => {
      movedRef.current = false;
    });
  }, []);

  useEffect(() => {
    return () => {
      dragAbortRef.current?.abort();
      document.body.classList.remove(
        "papilot-resizing",
        "papilot-resizing-rows",
        "papilot-moving-panel",
      );
    };
  }, []);

  const isDragging = drag !== null;
  useEffect(() => {
    if (!isDragging) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelMove();
      }
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [isDragging, cancelMove]);

  useEffect(() => {
    if (!enabled && movingRef.current) cancelMove();
  }, [enabled, cancelMove]);

  const sideRect = (dock: Dock): Rect => {
    const w = clamp(
      layout.sizes[dock === "left" ? "left" : "right"] ?? fallbackWidth,
      MIN_WIDTH,
      size.width - MAIN_WIDTH,
    );
    const h = clamp(
      layout.sizes.bottom ?? Math.min(size.height * 0.4, 300),
      MIN_HEIGHT,
      size.height - MAIN_HEIGHT,
    );
    if (dock === "left") return { x: size.left, y: size.top, width: w, height: size.height };
    if (dock === "right")
      return { x: size.left + size.width - w, y: size.top, width: w, height: size.height };
    return { x: size.left, y: size.top + size.height - h, width: size.width, height: h };
  };

  const targetAt = (
    event: PointerEvent,
    move: NonNullable<typeof movingRef.current>,
  ): DragTarget | null => {
    const point = { x: event.clientX, y: event.clientY };
    const source = layout.groups.find((group) => group.id === move.subject.group);
    const floatAt = (): DragTarget => {
      const shape = fitFloat(
        source?.dock === "float" && !move.subject.tab
          ? source.float
          : move.subject.tab
            ? { x: 0, y: 0, width: 340, height: 420 }
            : undefined,
        view,
      );
      return {
        kind: "float",
        rect: fitFloat({ ...shape, x: point.x - move.dx, y: point.y - move.dy }, view),
      };
    };
    if (!move.subject.tab && source?.dock === "float") return floatAt();

    const groups = Array.from(
      areaRef.current?.querySelectorAll<HTMLElement>("[data-group]") ?? [],
    ).sort((a, b) => Number(b.dataset.dock === "float") - Number(a.dataset.dock === "float"));
    for (const element of groups) {
      const id = element.dataset.group;
      const dock = element.dataset.dock as Dock | undefined;
      if (!id || !dock) continue;
      const strip = element.querySelector(".papilot-panel-strip");
      const body = element.querySelector(".papilot-panel-body");
      if (strip && inside(point, boxOf(strip))) {
        if (!move.subject.tab) {
          return id === move.subject.group
            ? null
            : { kind: "join", group: id, rect: boxOf(element) };
        }
        const own = Array.from(strip.querySelectorAll<HTMLElement>("[data-tab]"));
        const shownAt = tabIndex(
          point.x,
          own.map((tab) => ({ x: boxOf(tab).x, width: boxOf(tab).width })),
        );
        const targetTab = own[shownAt];
        const lastTab = own[own.length - 1];
        const at = targetTab
          ? boxOf(targetTab).x
          : lastTab
            ? boxOf(lastTab).x + boxOf(lastTab).width
            : boxOf(strip).x;
        const tabsThere = layout.groups.find((group) => group.id === id)?.tabs ?? [];
        const before = targetTab?.dataset.tab;
        const index =
          before && tabsThere.includes(before) ? tabsThere.indexOf(before) : tabsThere.length;
        const box = boxOf(strip);
        return {
          kind: "tabs",
          group: id,
          index,
          rect: { x: at - 1, y: box.y + 4, width: 2, height: box.height - 8 },
        };
      }
      if (body && inside(point, boxOf(body)) && move.subject.tab) {
        const box = boxOf(body);
        const zone = groupZone(point, box, dock);
        if (zone === "join") {
          return id === move.subject.group ? null : { kind: "join", group: id, rect: box };
        }
        return {
          kind: "split",
          group: id,
          rect:
            dock === "bottom"
              ? { ...box, x: box.x + box.width / 2, width: box.width / 2 }
              : { ...box, y: box.y + box.height / 2, height: box.height / 2 },
        };
      }
      if (inside(point, boxOf(element))) return null;
    }

    const page = middleBoxRef.current
      ? boxOf(middleBoxRef.current)
      : { x: size.left, y: size.top, width: size.width, height: size.height };
    const zone = move.subject.tab
      ? dropZone({ x: point.x - page.x, y: point.y - page.y }, page)
      : dropZone({ x: point.x - size.left, y: point.y - size.top }, size);
    if (zone === "float") return floatAt();
    return { kind: "dock", dock: zone, rect: sideRect(zone) };
  };

  const commitDrop = (subject: DragSubject, target: DragTarget) => {
    if (subject.tab) {
      const tab = subject.tab;
      if (target.kind === "tabs" || target.kind === "join") {
        update((current) =>
          moveTab(current, tab, target.group, target.kind === "tabs" ? target.index : undefined),
        );
      } else if (target.kind === "split") {
        update((current) => detachTab(current, tab, { nextTo: target.group }));
      } else if (target.kind === "dock") {
        update((current) => detachTab(current, tab, { dock: target.dock }));
      } else {
        update((current) => detachTab(current, tab, { dock: "float", float: target.rect }));
      }
      setAnnouncement(
        target.kind === "float"
          ? whereLabel.float
          : target.kind === "dock"
            ? whereLabel[target.dock]
            : whereLabel[layout.groups.find((group) => group.id === target.group)?.dock ?? "right"],
      );
      return;
    }
    if (target.kind === "join" || target.kind === "tabs") {
      update((current) => mergeGroup(current, subject.group, target.group));
      return;
    }
    if (target.kind === "dock") {
      update((current) => dockGroup(current, subject.group, target.dock));
      setAnnouncement(whereLabel[target.dock]);
      return;
    }
    if (target.kind === "float") {
      update((current) => dockGroup(current, subject.group, "float", target.rect));
      setAnnouncement(whereLabel.float);
    }
  };

  const startMove = (event: ReactPointerEvent<HTMLElement>, subject: DragSubject) => {
    if (!enabled || event.button !== 0 || movingRef.current) return;
    const groupElement = areaRef.current?.querySelector(`[data-group="${subject.group}"]`);
    const groupBox = groupElement?.getBoundingClientRect();
    if (!groupBox) return;
    const floats =
      !subject.tab && layout.groups.find((group) => group.id === subject.group)?.dock === "float";
    movingRef.current = {
      subject,
      pointer: event.pointerId,
      element: event.currentTarget,
      x: event.clientX,
      y: event.clientY,
      dx: floats ? event.clientX - groupBox.left : 24,
      dy: floats ? event.clientY - groupBox.top : 16,
      started: false,
    };
    movedRef.current = false;
    dragAbortRef.current?.abort();
    const controller = new AbortController();
    dragAbortRef.current = controller;
    const { signal } = controller;

    window.addEventListener(
      "pointermove",
      (moveEvent) => {
        const move = movingRef.current;
        if (!move || move.pointer !== moveEvent.pointerId) return;
        if (!moveEvent.buttons) {
          cancelMove();
          return;
        }
        if (!move.started) {
          if (Math.hypot(moveEvent.clientX - move.x, moveEvent.clientY - move.y) < 5) return;
          move.started = true;
          movedRef.current = true;
          document.body.classList.add("papilot-resizing", "papilot-moving-panel");
          try {
            move.element.setPointerCapture(move.pointer);
          } catch {
            // Pointer capture may not be supported for synthetic events.
          }
        }
        setDrag({ subject: move.subject, target: targetAt(moveEvent, move) });
      },
      { signal },
    );

    const onEnd = (endEvent: PointerEvent) => {
      const move = movingRef.current;
      const target = dragRef.current?.target;
      if (!move || move.pointer !== endEvent.pointerId) return;
      if (endEvent.type === "pointerup" && move.started && target) {
        commitDrop(move.subject, target);
      }
      cancelMove();
    };
    window.addEventListener("pointerup", onEnd, { signal });
    window.addEventListener("pointercancel", onEnd, { signal });
    window.addEventListener("blur", cancelMove, { signal });
  };

  const resizingRef = useRef<{
    x: number;
    y: number;
    start: number;
    float?: Rect | undefined;
    edge: Edge | Dock;
    group?: string | undefined;
  } | null>(null);

  const stopResize = () => {
    resizingRef.current = null;
    document.body.classList.remove("papilot-resizing", "papilot-resizing-rows");
  };

  const setSideSize = (dock: "left" | "right" | "bottom", value: number | undefined) => {
    update((current) => ({ ...current, sizes: { ...current.sizes, [dock]: value } }));
  };

  const setFloatRect = (groupId: string, rect: Rect) => {
    update((current) => ({
      ...current,
      groups: current.groups.map((group) =>
        group.id === groupId ? { ...group, float: rect } : group,
      ),
    }));
  };

  const sideMax = (dock: "left" | "right" | "bottom"): number =>
    dock === "bottom"
      ? Math.max(MIN_HEIGHT, size.height - MAIN_HEIGHT)
      : Math.max(MIN_WIDTH, size.width - MAIN_WIDTH - (dock === "left" ? rightWidth : leftWidth));

  const resizerHandlers = (dock: "left" | "right" | "bottom" | "float", group?: Group) => {
    const float = group ? fitFloat(group.float, view) : undefined;
    return {
      onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || resizingRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.currentTarget.tabIndex >= 0) event.currentTarget.focus();
        const column =
          dock === "float"
            ? null
            : areaRef.current
                ?.querySelector(
                  enabled ? `.papilot-panel-column[data-side="${dock}"]` : '[data-group="single"]',
                )
                ?.getBoundingClientRect();
        resizingRef.current = {
          x: event.clientX,
          y: event.clientY,
          start: column ? Math.round(dock === "bottom" ? column.height : column.width) : 0,
          float,
          edge: (event.currentTarget.dataset.edge as Edge | undefined) ?? dock,
          group: group?.id,
        };
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic test pointer events may not have active capture.
        }
        document.body.classList.add(
          "papilot-resizing",
          ...(dock === "bottom" ? ["papilot-resizing-rows"] : []),
        );
      },
      onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
        const start = resizingRef.current;
        if (!start) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (dock === "float" && start.float && start.group) {
          setFloatRect(start.group, resizeFloat(start.float, start.edge as Edge, dx, dy, view));
        } else if (dock === "bottom") {
          setSideSize("bottom", clamp(start.start - dy, MIN_HEIGHT, sideMax("bottom")));
        } else if (dock !== "float") {
          setSideSize(
            dock,
            clamp(start.start + (dock === "left" ? dx : -dx), MIN_WIDTH, sideMax(dock)),
          );
        }
      },
      onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        stopResize();
      },
      onPointerCancel: stopResize,
      onLostPointerCapture: stopResize,
      onDoubleClick: () => {
        if (dock === "float" && group) {
          setFloatRect(group.id, fitFloat(undefined, view));
        } else if (dock !== "float") {
          setSideSize(dock, undefined);
        }
      },
    };
  };

  const resizeKey =
    (dock: "left" | "right" | "bottom" | "float", group?: Group) =>
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (dock === "float") {
        if (!group) return;
        const float = fitFloat(group.float, view);
        if (event.key === "Enter") {
          event.preventDefault();
          setFloatRect(group.id, fitFloat(undefined, view));
          return;
        }
        const deltaMap: Record<string, readonly [number, number]> = {
          ArrowRight: [STEP, 0],
          ArrowLeft: [-STEP, 0],
          ArrowDown: [0, STEP],
          ArrowUp: [0, -STEP],
        };
        const delta = deltaMap[event.key];
        if (!delta) return;
        event.preventDefault();
        setFloatRect(
          group.id,
          fitFloat(
            { ...float, width: float.width + delta[0], height: float.height + delta[1] },
            view,
          ),
        );
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        setSideSize(dock, undefined);
        return;
      }
      const column = areaRef.current
        ?.querySelector(
          enabled ? `.papilot-panel-column[data-side="${dock}"]` : '[data-group="single"]',
        )
        ?.getBoundingClientRect();
      const now = column ? Math.round(dock === "bottom" ? column.height : column.width) : 0;
      const min = dock === "bottom" ? MIN_HEIGHT : MIN_WIDTH;
      const max = sideMax(dock);
      const growKey = dock === "bottom" ? "ArrowUp" : dock === "left" ? "ArrowRight" : "ArrowLeft";
      const shrinkKey =
        dock === "bottom" ? "ArrowDown" : dock === "left" ? "ArrowLeft" : "ArrowRight";
      const next =
        event.key === growKey
          ? now + STEP
          : event.key === shrinkKey
            ? now - STEP
            : event.key === "Home"
              ? max
              : event.key === "End"
                ? min
                : null;
      if (next === null) return;
      event.preventDefault();
      setSideSize(dock, clamp(next, min, max));
    };

  const chooseTab = (groupId: string, tabId: string) => {
    panels.setActive(tabId);
    update((current) =>
      selectTab(
        current,
        groupId === "single" ? (groupOf(current, tabId)?.id ?? groupId) : groupId,
        tabId,
      ),
    );
  };

  const mergeTarget = (group: Group): string | undefined => {
    const index = shown.findIndex((entry) => entry.group.id === group.id);
    const before = shown.slice(0, index).reverse();
    return (
      before.find((entry) => entry.group.dock === group.dock) ??
      shown.find((entry) => entry.group.id !== group.id)
    )?.group.id;
  };

  const moveGroup = (groupId: string, next: Dock | "fill") => {
    panels.dockTabGroup(groupId, next);
    setAnnouncement(whereLabel[next]);
  };

  const handleReset = () => {
    panels.reset();
    setAnnouncement(whereLabel.right);
  };

  const renderStrip = (
    entry: (typeof shown)[number],
    options: { readonly movable: boolean; readonly menu: boolean },
  ) => {
    const { group, own, selected } = entry;
    const position: Dock | "fill" = filled === group.id ? "fill" : group.dock;
    const choices: ReadonlyArray<Dock | "fill"> = [...DOCKS, "fill"];

    const onTabKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const index = own.findIndex(
        (tab) => event.target === document.getElementById(tabDomId(`${uid}-tab`, tab)),
      );
      if (index < 0) return;
      const next =
        event.key === "ArrowRight"
          ? index + 1
          : event.key === "ArrowLeft"
            ? index - 1
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? own.length - 1
                : null;
      if (next === null) return;
      event.preventDefault();
      const targetTab = own[(next + own.length) % own.length];
      if (!targetTab) return;
      chooseTab(group.id, targetTab);
      document.getElementById(tabDomId(`${uid}-tab`, targetTab))?.focus();
    };

    const renderTab = (id: string) => {
      const tab = byId.get(id);
      if (!tab) return null;
      const isSelected = id === selected;
      const tabButton = (
        <button
          type="button"
          role="tab"
          id={tabDomId(`${uid}-tab`, id)}
          aria-selected={isSelected}
          aria-controls={tabDomId(`${uid}-pane`, id)}
          tabIndex={isSelected ? 0 : -1}
          onPointerDown={
            options.movable ? (event) => startMove(event, { tab: id, group: group.id }) : undefined
          }
          onClickCapture={(event) => {
            if (movedRef.current && event.detail > 0) {
              movedRef.current = false;
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onClick={() => chooseTab(group.id, id)}
          onAuxClick={
            tab.onClose
              ? (event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    tab.onClose?.();
                  }
                }
              : undefined
          }
          className={cn(
            "relative flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium select-none focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            tab.pinned && "flex-none px-2",
          )}
        >
          <span className="shrink-0">{tab.icon}</span>
          <span className={cn("truncate text-left", tab.pinned && "sr-only")}>{tab.label}</span>
          {tab.badge}
        </button>
      );

      return (
        <span
          key={id}
          data-tab={id}
          data-selected={isSelected ? "true" : undefined}
          data-pinned={tab.pinned ? "true" : undefined}
          data-dragging={drag?.subject.tab === id ? "true" : undefined}
          className={cn(
            "papilot-panel-tab relative flex items-center rounded-md transition-colors",
            tab.pinned ? "shrink-0" : "min-w-12 max-w-48 flex-initial",
            isSelected ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            drag?.subject.tab === id && "opacity-45",
          )}
        >
          <SharedTooltipTrigger render={tabButton} label={tab.tooltip ?? tab.label} side="bottom" />
          {tab.onClose ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-micro"
              aria-label={tab.closeLabel ?? gt`Close`}
              onClick={tab.onClose}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </span>
      );
    };

    const pinnedTabs = own.filter((id) => byId.get(id)?.pinned);
    const regularTabs = own.filter((id) => !byId.get(id)?.pinned);

    return (
      <div
        className="papilot-panel-strip flex h-[var(--workspace-topbar-height)] min-w-0 shrink-0 items-center gap-1 border-b border-border bg-background px-1.5"
        onPointerDown={
          options.movable
            ? (event) => {
                const control = (event.target as Element).closest(
                  ':is(button, a, input, [tabindex], [role]:not([role="tablist"], [role="none"]))',
                );
                if (
                  control &&
                  control !== event.currentTarget &&
                  event.currentTarget.contains(control)
                ) {
                  return;
                }
                startMove(event, { group: group.id });
              }
            : undefined
        }
      >
        {filled === group.id ? lead : null}
        <div
          className="flex min-w-0 flex-1 items-center gap-0.5 self-stretch px-1"
          role="tablist"
          aria-label={label}
          onKeyDown={onTabKeys}
        >
          {pinnedTabs.map(renderTab)}
          {pinnedTabs.length > 0 && regularTabs.length > 0 ? (
            <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />
          ) : null}
          <div
            className="flex min-w-0 flex-1 items-center gap-0.5 self-stretch overflow-x-auto [scrollbar-width:none]"
            role="none"
            onWheel={(event) => {
              if (!event.deltaX && event.deltaY) {
                event.currentTarget.scrollLeft += event.deltaY;
              }
            }}
          >
            {regularTabs.map(renderTab)}
          </div>
        </div>
        {options.menu ? (
          <span
            className="shrink-0"
            onPointerDown={(event) => {
              event.stopPropagation();
              startMove(event, { group: group.id });
            }}
            onClickCapture={(event) => {
              if (movedRef.current && event.detail > 0) {
                movedRef.current = false;
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          >
            <Menu>
              <SharedTooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={gt`Panel position: ${{ position: whereLabel[position] }}`}
                      />
                    }
                  >
                    <DockIcon position={position} />
                  </MenuTrigger>
                }
                label={gt`Panel position: ${{ position: whereLabel[position] }}`}
                side="bottom"
              />
              <MenuPopup align="end">
                {choices.map((value) => (
                  <Fragment key={value}>
                    {value === "fill" ? <MenuSeparator /> : null}
                    <MenuItem onClick={() => moveGroup(group.id, value)}>
                      <DockIcon position={value} />
                      <span className="flex-1">{actionLabel[value]}</span>
                      {position === value ? <CheckIcon className="size-3.5 text-primary" /> : null}
                    </MenuItem>
                  </Fragment>
                ))}
                <MenuSeparator />
                <MenuItem
                  disabled={own.length < 2}
                  onClick={() =>
                    update((current) => detachTab(current, selected, { nextTo: group.id }))
                  }
                >
                  <Columns2Icon className="size-4" />
                  <span>{gt`Move tab to a new group`}</span>
                </MenuItem>
                <MenuItem
                  disabled={shown.length < 2}
                  onClick={() =>
                    update((current) => mergeGroup(current, group.id, mergeTarget(group)))
                  }
                >
                  <PanelRightIcon className="size-4" />
                  <span>{gt`Merge with another group`}</span>
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={() => panels.setHidden(true)}>
                  <EyeOffIcon className="size-4" />
                  <span>{gt`Hide panels`}</span>
                </MenuItem>
                <MenuItem onClick={handleReset}>
                  <RotateCcwIcon className="size-4" />
                  <span>{gt`Reset panel layout`}</span>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </span>
        ) : null}
      </div>
    );
  };

  const renderGroup = (
    entry: (typeof shown)[number],
    options: { readonly movable: boolean; readonly menu: boolean },
  ) => (
    <section
      key={entry.group.id}
      data-group={entry.group.id}
      data-dock={entry.group.dock}
      data-filled={filled === entry.group.id ? "true" : undefined}
      aria-label={byId.get(entry.selected)?.label ?? label}
      className="papilot-panel-group relative flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {renderStrip(entry, options)}
      <div
        className="papilot-panel-body relative flex min-h-0 flex-1 flex-col overflow-hidden"
        ref={(element) => {
          if (element) {
            bodiesRef.current.set(entry.group.id, element);
          } else if (bodiesRef.current.get(entry.group.id)?.isConnected === false) {
            bodiesRef.current.delete(entry.group.id);
          }
        }}
      />
    </section>
  );

  const sideResizer = (dock: "left" | "right" | "bottom", value: number) => (
    <div
      className="papilot-panel-resizer"
      data-side={dock}
      role="separator"
      tabIndex={0}
      aria-orientation={dock === "bottom" ? "horizontal" : "vertical"}
      aria-label={gt`Resize side panels`}
      aria-valuenow={value}
      aria-valuemin={dock === "bottom" ? MIN_HEIGHT : MIN_WIDTH}
      aria-valuemax={sideMax(dock)}
      onKeyDown={resizeKey(dock)}
      {...resizerHandlers(dock)}
      style={
        dock === "left"
          ? {
              left: "calc(var(--papilot-left-width) - 4px)",
              bottom: "var(--papilot-bottom-height, 0px)",
            }
          : dock === "right"
            ? {
                right: "calc(var(--papilot-right-width) - 4px)",
                bottom: "var(--papilot-bottom-height, 0px)",
              }
            : { bottom: "calc(var(--papilot-bottom-height) - 4px)" }
      }
    />
  );

  const allTabs = shown.flatMap((entry) => entry.own);
  const singleEntry = {
    group: { id: "single", dock: "right" as Dock, tabs: allTabs, selected: single ?? NEW_TASK },
    own: allTabs,
    selected: single ?? NEW_TASK,
  };
  const covered = enabled && Boolean(filled && shown.some((entry) => entry.group.id === filled));
  const templateStyle = enabled
    ? ({
        ...tracks,
        gridTemplateColumns: `${leftWidth > 0 ? "var(--papilot-left-width) " : ""}minmax(0,1fr)${rightWidth > 0 ? " var(--papilot-right-width)" : ""}`,
        gridTemplateRows: `minmax(0,1fr)${bottomHeight > 0 ? " var(--papilot-bottom-height)" : ""}`,
      } as CSSProperties)
    : tracks;

  const portals = mountedTabs.flatMap((tab) => {
    const host = paneHosts.get(tab.id);
    if (!host) return [];
    return [createPortal(tab.content, host, tab.id)];
  });

  // Trigger portal host creation on mount/tab list updates even if mountedKey didn't change.
  void mountedKey;

  return (
    <div
      ref={areaRef}
      style={templateStyle}
      data-hidden={hidden ? "true" : undefined}
      data-filled={covered ? "true" : undefined}
      data-left={enabled && leftWidth > 0 ? "true" : undefined}
      data-right={enabled && rightWidth > 0 ? "true" : undefined}
      className={cn(
        "papilot-panel-layout relative grid min-h-0 min-w-0 flex-1",
        !enabled && "is-single",
        !enabled && singlePane === "middle" && "show-middle",
        !enabled && singlePane === "panel" && "show-panel",
        className,
      )}
    >
      {enabled && left.length > 0 ? (
        <div
          key="left"
          className="papilot-panel-column flex min-h-0 min-w-0 flex-col border-r border-border bg-background"
          data-side="left"
          hidden={hidden}
          inert={covered && !left.some((entry) => entry.group.id === filled)}
        >
          {left.map((entry) => renderGroup(entry, { movable: true, menu: true }))}
        </div>
      ) : null}

      <div
        key="middle"
        ref={middleBoxRef}
        className="papilot-panel-middle flex min-h-0 min-w-0 flex-col"
        style={enabled ? { gridColumn: leftWidth > 0 ? 2 : 1 } : undefined}
        inert={covered || (!enabled && singlePane === "panel")}
      >
        {middle}
      </div>

      {enabled && right.length > 0 ? (
        <div
          key="right"
          className="papilot-panel-column flex min-h-0 min-w-0 flex-col border-l border-border bg-background"
          data-side="right"
          hidden={hidden}
          style={{ gridColumn: leftWidth > 0 ? 3 : 2 }}
          inert={covered && !right.some((entry) => entry.group.id === filled)}
        >
          {right.map((entry) => renderGroup(entry, { movable: true, menu: true }))}
        </div>
      ) : null}

      {enabled && bottom.length > 0 ? (
        <div
          key="bottom"
          className="papilot-panel-column flex min-h-0 min-w-0 flex-row border-t border-border bg-background"
          data-side="bottom"
          hidden={hidden}
          inert={covered && !bottom.some((entry) => entry.group.id === filled)}
        >
          {bottom.map((entry) => renderGroup(entry, { movable: true, menu: true }))}
        </div>
      ) : null}

      {!enabled && allTabs.length > 0 ? (
        <section
          key="single"
          data-group="single"
          data-dock="bottom"
          hidden={hidden || singlePane === "middle"}
          inert={hidden || singlePane === "middle"}
          aria-label={byId.get(singleEntry.selected)?.label ?? label}
          className="papilot-panel-group relative flex min-h-0 min-w-0 flex-col bg-background"
        >
          {renderStrip(singleEntry, { movable: false, menu: false })}
          <div
            className="papilot-panel-body relative flex min-h-0 flex-1 flex-col overflow-hidden"
            ref={(element) => {
              if (element) bodiesRef.current.set("single", element);
            }}
          />
        </section>
      ) : null}

      {enabled && !hidden && !covered && leftWidth > 0 ? (
        <Fragment key="resize-left">{sideResizer("left", leftWidth)}</Fragment>
      ) : null}
      {enabled && !hidden && !covered && rightWidth > 0 ? (
        <Fragment key="resize-right">{sideResizer("right", rightWidth)}</Fragment>
      ) : null}
      {!hidden && !covered && bottomHeight > 0 && (enabled || singlePane === undefined) ? (
        <Fragment key="resize-bottom">{sideResizer("bottom", bottomHeight)}</Fragment>
      ) : null}

      {enabled
        ? floating.map((entry) => {
            const rect = fitFloat(
              drag &&
                !drag.subject.tab &&
                drag.subject.group === entry.group.id &&
                drag.target?.kind === "float"
                ? drag.target.rect
                : entry.group.float,
              view,
            );
            return (
              <div
                key={entry.group.id}
                data-float-group={entry.group.id}
                data-filled={filled === entry.group.id ? "true" : undefined}
                hidden={hidden || (covered && filled !== entry.group.id)}
                className="papilot-panel-float fixed z-20"
                style={{
                  left: rect.x,
                  top: rect.y,
                  width: rect.width,
                  height: rect.height,
                }}
              >
                {renderGroup(entry, { movable: true, menu: true })}
                {EDGES.map((edge) =>
                  edge === "se" ? (
                    <div
                      key={edge}
                      className="papilot-panel-corner"
                      data-edge={edge}
                      role="separator"
                      tabIndex={0}
                      aria-label={gt`Resize floating panel`}
                      aria-valuenow={rect.width}
                      aria-valuemin={MIN_WIDTH}
                      aria-valuemax={view.width}
                      aria-valuetext={`${rect.width} × ${rect.height}`}
                      onKeyDown={resizeKey("float", entry.group)}
                      {...resizerHandlers("float", entry.group)}
                    />
                  ) : (
                    <div
                      key={edge}
                      className="papilot-panel-edge"
                      data-edge={edge}
                      aria-hidden="true"
                      {...resizerHandlers("float", entry.group)}
                    />
                  ),
                )}
              </div>
            );
          })
        : null}

      {enabled &&
      drag?.target &&
      !(
        drag.target.kind === "float" &&
        !drag.subject.tab &&
        layout.groups.find((group) => group.id === drag.subject.group)?.dock === "float"
      ) ? (
        <div
          className="papilot-dock-preview pointer-events-none fixed z-30"
          data-zone={drag.target.kind === "dock" ? drag.target.dock : drag.target.kind}
          aria-hidden="true"
          style={{
            left: drag.target.rect.x,
            top: drag.target.rect.y,
            width: drag.target.rect.width,
            height: drag.target.rect.height,
          }}
        />
      ) : null}

      <div key="announcement" className="sr-only" aria-live="polite">
        {announcement}
      </div>
      <Fragment key="panes">{portals}</Fragment>
    </div>
  );
}
