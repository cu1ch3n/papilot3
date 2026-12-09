import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Code2Icon,
  HandIcon,
  MousePointer2Icon,
  PenLineIcon,
  Redo2Icon,
  SquareDashedIcon,
  StickyNoteIcon,
  StrikethroughIcon,
  Undo2Icon,
  Wand2Icon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { AnnotationColorGroup } from "../../client/manuscriptClient";
import {
  COLOR_GROUPS,
  PRESET_STAMPS,
  stampSlotKey,
  type PdfTool,
  type QuickNoteStamp,
} from "./toolRailLogic";

export interface PdfToolRailHistory {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undo: () => void;
  readonly redo: () => void;
}

interface ToolItemSpec {
  readonly id: PdfTool;
  readonly label: string;
  readonly shortcut: string;
  readonly hint: string;
  readonly icon: ReactNode;
}

function useToolItems(sourceTool: boolean): ReadonlyArray<ToolItemSpec> {
  const gt = useGT();
  return [
    {
      id: "magic",
      label: gt`Magic pen`,
      shortcut: "Q",
      hint: gt`Drag over text or click a spot, then pick a quick note. Press 1-5 to lock one on the pen.`,
      icon: <Wand2Icon className="size-4" />,
    },
    {
      id: "note",
      label: gt`Note`,
      shortcut: "T",
      hint: gt`Drag over text and write a note. Click again to pick a color group.`,
      icon: <PenLineIcon className="size-4" />,
    },
    {
      id: "region",
      label: gt`Region`,
      shortcut: "M",
      hint: gt`Draw a box around a figure, table, or equation.`,
      icon: <SquareDashedIcon className="size-4" />,
    },
    {
      id: "point",
      label: gt`Sticky note`,
      shortcut: "P",
      hint: gt`Click anywhere on the page to leave a note there.`,
      icon: <StickyNoteIcon className="size-4" />,
    },
    {
      id: "delete",
      label: gt`Strike-through`,
      shortcut: "D",
      hint: gt`Strike out text to ask for it to be removed or replaced.`,
      icon: <StrikethroughIcon className="size-4" />,
    },
    ...(sourceTool
      ? [
          {
            id: "source" as const,
            label: gt`Edit source`,
            shortcut: "E",
            hint: gt`Click a passage to jump to its LaTeX source.`,
            icon: <Code2Icon className="size-4" />,
          },
        ]
      : []),
    {
      id: "select",
      label: gt`Select`,
      shortcut: "V",
      hint: gt`Select text to copy it or add a note.`,
      icon: <MousePointer2Icon className="size-4" />,
    },
    {
      id: "hand",
      label: gt`Hand`,
      shortcut: "H",
      hint: gt`Drag to move around the page. Hold Space to use it with any tool.`,
      icon: <HandIcon className="size-4" />,
    },
  ];
}

export function PdfToolRail(props: {
  readonly tool: PdfTool;
  readonly onTool: (tool: PdfTool) => void;
  readonly group: AnnotationColorGroup | null;
  readonly onGroup?: ((group: AnnotationColorGroup | null) => void) | undefined;
  readonly disabled?: boolean | undefined;
  readonly sourceTool?: boolean | undefined;
  readonly stamps?: ReadonlyArray<QuickNoteStamp> | undefined;
  readonly lockedStamp: number | null;
  readonly onLockStamp: (slot: number | null) => void;
  readonly history?: PdfToolRailHistory | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const {
    tool,
    onTool,
    group,
    onGroup,
    disabled = false,
    sourceTool = true,
    stamps = PRESET_STAMPS,
    lockedStamp,
    onLockStamp,
    history,
  } = props;
  const railId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 680px)").matches,
  );
  const swipeStartRef = useRef<{ readonly x: number; readonly y: number } | null>(null);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 680px)");
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  const toggleCollapse = (next = !collapsed) => {
    setCollapsed(next);
    if (mobile && next && tool !== "select") {
      onTool("select");
    }
  };

  const items = useToolItems(sourceTool);
  const visibleItems = mobile ? items.filter((item) => item.id !== "hand") : items;
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  const undoShortcut = isMac ? "⌘Z" : "Ctrl+Z";
  const redoShortcut = isMac ? "⌘⇧Z" : "Ctrl+Shift+Z";

  const activeGroupSpec = COLOR_GROUPS.find((entry) => entry.id === group) ?? null;

  const renderToolButton = (item: ToolItemSpec) => {
    const pressed = tool === item.id;
    const isDisabled =
      disabled && item.id !== "select" && item.id !== "hand" && item.id !== "source";

    const tooltipContent = (
      <span className="flex flex-col gap-0.5 text-left">
        <span className="flex items-center justify-between gap-2 font-medium">
          <span>{item.label}</span>
          <Kbd>{item.shortcut}</Kbd>
        </span>
        <span className="max-w-52 text-xs text-muted-foreground">{item.hint}</span>
      </span>
    );

    const buttonClass = cn(
      "papilot-rail-tool relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
      pressed
        ? "bg-primary text-primary-foreground shadow-xs"
        : "text-foreground/80 hover:bg-accent hover:text-foreground",
    );

    if (item.id === "magic") {
      return (
        <Menu key={item.id}>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <button
                    type="button"
                    data-pdf-tool={item.id}
                    aria-label={item.label}
                    aria-pressed={pressed}
                    aria-keyshortcuts={item.shortcut}
                    disabled={isDisabled}
                    className={buttonClass}
                    onClick={(event) => {
                      if (!pressed) {
                        event.preventDefault();
                        onTool("magic");
                      }
                    }}
                  />
                }
              >
                {item.icon}
                {lockedStamp !== null ? (
                  <span
                    aria-hidden="true"
                    className="absolute -right-0.5 -bottom-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-purple-600 px-1 text-[9px] font-semibold leading-none text-white ring-2 ring-card"
                  >
                    {stampSlotKey(lockedStamp)}
                  </span>
                ) : null}
              </MenuTrigger>
            }
            label={tooltipContent}
            side={mobile ? "top" : "right"}
          />
          <MenuPopup align="start" side={mobile ? "top" : "right"}>
            <MenuItem
              onClick={() => {
                onTool("magic");
                onLockStamp(null);
              }}
            >
              <span className="flex-1">{gt`Ask every time`}</span>
              <Kbd>0</Kbd>
              {lockedStamp === null ? <CheckIcon className="size-3.5 text-primary" /> : null}
            </MenuItem>
            <MenuSeparator />
            {stamps.map((stamp, index) => (
              <MenuItem
                key={stamp.id}
                onClick={() => {
                  onTool("magic");
                  onLockStamp(index);
                }}
              >
                <span className="flex-1">{resolveMessage(stamp.label)}</span>
                <Kbd>{stampSlotKey(index)}</Kbd>
                {lockedStamp === index ? <CheckIcon className="size-3.5 text-primary" /> : null}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      );
    }

    if (item.id === "note" && onGroup) {
      return (
        <Menu key={item.id}>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <button
                    type="button"
                    data-pdf-tool={item.id}
                    aria-label={item.label}
                    aria-pressed={pressed}
                    aria-keyshortcuts={item.shortcut}
                    disabled={isDisabled}
                    className={buttonClass}
                    onClick={(event) => {
                      if (!pressed) {
                        event.preventDefault();
                        onTool("note");
                      }
                    }}
                  />
                }
              >
                {item.icon}
                {activeGroupSpec ? (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute bottom-1 left-1/2 h-0.5 w-3.5 -translate-x-1/2 rounded-full",
                      activeGroupSpec.swatchClass,
                    )}
                  />
                ) : null}
              </MenuTrigger>
            }
            label={tooltipContent}
            side={mobile ? "top" : "right"}
          />
          <MenuPopup align="start" side={mobile ? "top" : "right"}>
            <MenuItem
              onClick={() => {
                onTool("note");
                onGroup(null);
              }}
            >
              <span className="flex-1">{gt`No color group`}</span>
              {group === null ? <CheckIcon className="size-3.5 text-primary" /> : null}
            </MenuItem>
            <MenuSeparator />
            {COLOR_GROUPS.map((entry) => (
              <MenuItem
                key={entry.id}
                onClick={() => {
                  onTool("note");
                  onGroup(entry.id);
                }}
              >
                <span className={cn("size-2.5 rounded-full", entry.swatchClass)} />
                <span className="flex-1">{resolveMessage(entry.label)}</span>
                {group === entry.id ? <CheckIcon className="size-3.5 text-primary" /> : null}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      );
    }

    return (
      <SharedTooltipTrigger
        key={item.id}
        render={
          <button
            type="button"
            data-pdf-tool={item.id}
            aria-label={item.label}
            aria-pressed={pressed}
            aria-keyshortcuts={item.shortcut}
            disabled={isDisabled}
            className={buttonClass}
            onClick={() => onTool(item.id)}
          >
            {item.icon}
          </button>
        }
        label={tooltipContent}
        side={mobile ? "top" : "right"}
      />
    );
  };

  return (
    <div
      className="papilot-pdf-rail"
      data-collapsed={collapsed ? "true" : "false"}
      data-mobile={mobile ? "true" : "false"}
      role="toolbar"
      aria-orientation={mobile ? "horizontal" : "vertical"}
      aria-label={gt`Marking tools`}
      onTouchStart={(event) => {
        const touch = event.touches[0];
        if (!mobile || event.touches.length !== 1 || !touch) {
          swipeStartRef.current = null;
          return;
        }
        swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
      }}
      onTouchEnd={(event) => {
        const start = swipeStartRef.current;
        swipeStartRef.current = null;
        const touch = event.changedTouches[0];
        if (!mobile || !start || !touch) return;
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        if (Math.abs(dy) <= Math.abs(dx) * 1.5) return;
        if (!collapsed && dy > 28) toggleCollapse(true);
        else if (collapsed && dy < -20) toggleCollapse(false);
      }}
      onTouchCancel={() => {
        swipeStartRef.current = null;
      }}
    >
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            className="papilot-rail-toggle flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={!collapsed}
            aria-controls={railId}
            aria-label={collapsed ? gt`Expand marking tools` : gt`Collapse marking tools`}
            onClick={() => toggleCollapse()}
          >
            {collapsed === mobile ? (
              <ChevronUpIcon className="size-3.5" />
            ) : (
              <ChevronDownIcon className="size-3.5" />
            )}
          </button>
        }
        label={collapsed ? gt`Expand marking tools` : gt`Collapse marking tools`}
        side={mobile ? "top" : "right"}
      />

      <div id={railId} className="papilot-rail-items" hidden={collapsed}>
        <div className="papilot-rail-tools">{visibleItems.map(renderToolButton)}</div>
        {history ? (
          <div className="papilot-rail-history">
            <span className="papilot-rail-separator" aria-hidden="true" />
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  data-pdf-action="undo"
                  aria-label={gt`Undo`}
                  aria-keyshortcuts={isMac ? "Meta+Z" : "Control+Z"}
                  disabled={!history.canUndo}
                  onClick={history.undo}
                  className="papilot-rail-tool flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-foreground/80 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
                >
                  <Undo2Icon className="size-4" />
                </button>
              }
              label={
                <span className="flex items-center gap-2">
                  <span>{gt`Undo`}</span>
                  <Kbd>{undoShortcut}</Kbd>
                </span>
              }
              side={mobile ? "top" : "right"}
            />
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  data-pdf-action="redo"
                  aria-label={gt`Redo`}
                  aria-keyshortcuts={isMac ? "Meta+Shift+Z" : "Control+Shift+Z"}
                  disabled={!history.canRedo}
                  onClick={history.redo}
                  className="papilot-rail-tool flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-foreground/80 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
                >
                  <Redo2Icon className="size-4" />
                </button>
              }
              label={
                <span className="flex items-center gap-2">
                  <span>{gt`Redo`}</span>
                  <Kbd>{redoShortcut}</Kbd>
                </span>
              }
              side={mobile ? "top" : "right"}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function CompactToolGroup(props: {
  readonly tool: PdfTool;
  readonly onTool: (tool: PdfTool) => void;
  readonly sourceTool?: boolean | undefined;
  readonly history?: PdfToolRailHistory | undefined;
}) {
  const gt = useGT();
  const items = useToolItems(props.sourceTool ?? true);
  const activeItem = items.find((item) => item.id === props.tool) ?? items[0]!;

  return (
    <div className="papilot-compact-tools items-center gap-1">
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={gt`Marking tool: ${{ tool: activeItem.label }}`}
                />
              }
            >
              {activeItem.icon}
            </MenuTrigger>
          }
          label={gt`Marking tool: ${{ tool: activeItem.label }}`}
          side="bottom"
        />
        <MenuPopup align="start">
          {items.map((item) => (
            <MenuItem key={item.id} onClick={() => props.onTool(item.id)}>
              {item.icon}
              <span className="flex-1">{item.label}</span>
              <Kbd>{item.shortcut}</Kbd>
              {item.id === props.tool ? <CheckIcon className="size-3.5 text-primary" /> : null}
            </MenuItem>
          ))}
          {props.history ? (
            <>
              <MenuSeparator />
              <MenuItem disabled={!props.history.canUndo} onClick={props.history.undo}>
                <Undo2Icon className="size-4" />
                <span>{gt`Undo`}</span>
              </MenuItem>
              <MenuItem disabled={!props.history.canRedo} onClick={props.history.redo}>
                <Redo2Icon className="size-4" />
                <span>{gt`Redo`}</span>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  );
}
