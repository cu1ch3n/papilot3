import { T, useGT } from "gt-react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckIcon,
  DownloadIcon,
  FileDiffIcon,
  FileDownIcon,
  FileTextIcon,
  HistoryIcon,
  ListIcon,
  Loader2Icon,
  PanelLeftIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlayIcon,
  SearchIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import type {
  BuildProblem,
  ManuscriptBuildState,
  OutlineItem,
} from "../../client/manuscriptClient";

export type ManuscriptMode = "pdf" | "changes";

export function ManuscriptTopBar(props: {
  readonly mode: ManuscriptMode;
  readonly onModeChange: (mode: ManuscriptMode) => void;
  readonly changeCount: { readonly reviewed: number; readonly total: number };
  readonly buildState: ManuscriptBuildState;
  readonly outline: ReadonlyArray<OutlineItem>;
  readonly currentPage: number;
  readonly onSelectOutline: (item: OutlineItem) => void;
  readonly onOpenHistory: () => void;
  readonly onExportPdf: () => void;
  readonly onCompile: () => void;
  readonly onJumpProblem: (problem: BuildProblem) => void;
  readonly panelsHidden: boolean;
  readonly onTogglePanels: () => void;
  readonly findOpen: boolean;
  readonly onToggleFind: () => void;
  readonly onToggleSidebar?: (() => void) | undefined;
  readonly sidebarInset?: boolean | undefined;
  readonly compactTools?: ReactNode;
  readonly problemsOpen: boolean;
  readonly onProblemsOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const {
    mode,
    onModeChange,
    changeCount,
    buildState,
    outline,
    currentPage,
    onSelectOutline,
    onOpenHistory,
    onExportPdf,
    onCompile,
    onJumpProblem,
    panelsHidden,
    onTogglePanels,
    findOpen,
    onToggleFind,
    onToggleSidebar,
    sidebarInset = true,
    compactTools,
    problemsOpen,
    onProblemsOpenChange,
  } = props;

  const errorProblems = buildState.problems.filter((problem) => problem.severity === "error");
  const warningProblems = buildState.problems.filter((problem) => problem.severity === "warning");
  const minorProblems = buildState.problems.filter((problem) => problem.severity === "minor");
  const problemBadgeCount = errorProblems.length || warningProblems.length;
  const isBuilding = buildState.status === "building";
  const isFailed = buildState.status === "failed";

  const compileLabel = isBuilding
    ? gt`Compiling PDF`
    : isFailed
      ? gt`Compilation failed. Retry compile`
      : gt`Recompile PDF`;

  const problemsLabel =
    errorProblems.length > 0
      ? gt`Compilation errors (${{ count: String(errorProblems.length) }})`
      : warningProblems.length > 0
        ? gt`Compilation warnings (${{ count: String(warningProblems.length) }})`
        : gt`Compilation log`;

  const panelToggleLabel = panelsHidden ? gt`Show panels` : gt`Hide panels`;

  return (
    <header
      data-manuscript-topbar
      className={cn(
        "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 border-b border-border bg-background px-3",
        sidebarInset && !onToggleSidebar && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
    >
      {onToggleSidebar ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Toggle sidebar`}
              onClick={onToggleSidebar}
            >
              <PanelLeftIcon className="size-4" />
            </Button>
          }
          label={gt`Toggle sidebar`}
          side="bottom"
        />
      ) : null}

      <div
        role="group"
        aria-label={gt`Document view`}
        className="inline-grid shrink-0 grid-cols-2 rounded-lg bg-muted p-0.5"
      >
        <button
          type="button"
          data-mode-switch="pdf"
          aria-pressed={mode === "pdf"}
          onClick={() => onModeChange("pdf")}
          className={cn(
            "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
            mode === "pdf"
              ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only sm:not-sr-only sm:inline">PDF</span>
        </button>
        <button
          type="button"
          data-mode-switch="changes"
          aria-pressed={mode === "changes"}
          onClick={() => onModeChange("changes")}
          className={cn(
            "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
            mode === "changes"
              ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <FileDiffIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only sm:not-sr-only sm:inline">
            <T>Changes</T>
          </span>
        </button>
      </div>

      {compactTools}

      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  aria-label={gt`Contents`}
                  data-manuscript-outline-trigger
                />
              }
            >
              <ListIcon className="size-3.5" />
              <span className="hidden lg:inline">
                <T>Contents</T>
              </span>
            </MenuTrigger>
          }
          label={gt`Document outline`}
          side="bottom"
        />
        <MenuPopup align="start">
          {outline.length === 0 ? (
            <MenuItem disabled>
              <span>{gt`No outline bookmarks`}</span>
            </MenuItem>
          ) : (
            outline.map((item) => {
              const active = item.page === currentPage;
              return (
                <MenuItem key={item.id} onClick={() => onSelectOutline(item)}>
                  <span
                    className="flex-1 truncate"
                    style={{ paddingLeft: `${Math.min(item.level, 4) * 12}px` }}
                  >
                    {item.title}
                  </span>
                  <span className="ml-3 text-xs tabular-nums text-muted-foreground">
                    {item.page}
                  </span>
                  {active ? <CheckIcon className="size-3.5 text-primary" /> : null}
                </MenuItem>
              );
            })
          )}
        </MenuPopup>
      </Menu>

      <div className="min-w-0 flex-1" />

      <div className="flex shrink-0 items-center gap-1">
        <span
          data-change-counter
          aria-label={gt`Reviewed changes: ${{ reviewed: String(changeCount.reviewed) }} of ${{ total: String(changeCount.total) }}`}
          className="px-1.5 text-xs font-medium tabular-nums text-muted-foreground"
        >
          <span className="text-foreground">{changeCount.reviewed}</span>
          {" / "}
          {changeCount.total}
        </span>

        {mode === "pdf" ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={gt`Find in PDF`}
                aria-pressed={findOpen}
                onClick={onToggleFind}
              >
                <SearchIcon className="size-4" />
              </Button>
            }
            label={gt`Find in PDF`}
            side="bottom"
          />
        ) : null}

        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Paper history`}
              onClick={onOpenHistory}
            >
              <HistoryIcon className="size-4" />
            </Button>
          }
          label={gt`Paper history`}
          side="bottom"
        />

        <Menu>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={gt`Export PDF`}
                    data-export-pdf-trigger
                  />
                }
              >
                <FileDownIcon className="size-4" />
              </MenuTrigger>
            }
            label={gt`Export PDF`}
            side="bottom"
          />
          <MenuPopup align="end">
            <MenuItem onClick={onExportPdf}>
              <DownloadIcon className="size-4" />
              <span>{gt`Download PDF`}</span>
            </MenuItem>
          </MenuPopup>
        </Menu>

        <Popover open={problemsOpen} onOpenChange={onProblemsOpenChange}>
          <SharedTooltipTrigger
            render={
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={problemsLabel}
                    data-problems-trigger
                    data-severity={
                      errorProblems.length > 0
                        ? "error"
                        : warningProblems.length > 0
                          ? "warning"
                          : undefined
                    }
                  />
                }
              >
                <span className="relative inline-flex items-center justify-center">
                  {errorProblems.length > 0 ? (
                    <AlertCircleIcon className="size-4 text-destructive" />
                  ) : (
                    <AlertTriangleIcon className="size-4" />
                  )}
                  {problemBadgeCount > 0 ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute -top-1.5 -right-2 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 text-[9px] font-semibold leading-none",
                        errorProblems.length > 0
                          ? "bg-destructive text-white"
                          : "bg-amber-500 text-white",
                      )}
                    >
                      {problemBadgeCount > 99 ? "99+" : problemBadgeCount}
                    </span>
                  ) : null}
                </span>
              </PopoverTrigger>
            }
            label={problemsLabel}
            side="bottom"
          />
          <PopoverPopup align="end" className="w-80">
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <span className="text-xs font-semibold text-foreground">
                <T>Compilation problems</T>
              </span>
              {isBuilding ? (
                <Badge size="sm" variant="info">
                  <T>Compiling</T>
                </Badge>
              ) : null}
            </div>
            <div className="max-h-72 overflow-y-auto p-2">
              {buildState.problems.length === 0 ? (
                <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                  <T>No problems in the last build.</T>
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {[
                    {
                      id: "errors",
                      heading: gt`Errors`,
                      items: errorProblems,
                      dotClass: "bg-destructive",
                    },
                    {
                      id: "warnings",
                      heading: gt`Warnings`,
                      items: warningProblems,
                      dotClass: "bg-amber-500",
                    },
                    {
                      id: "minor",
                      heading: gt`Typesetting remarks`,
                      items: minorProblems,
                      dotClass: "bg-muted-foreground",
                    },
                  ]
                    .filter((group) => group.items.length > 0)
                    .map((group) => (
                      <section key={group.id} className="flex flex-col gap-1">
                        <h3 className="flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground">
                          <span>{group.heading}</span>
                          <span className="tabular-nums">{group.items.length}</span>
                        </h3>
                        <ul className="flex flex-col gap-0.5">
                          {group.items.map((problem) => (
                            <li key={problem.id}>
                              <button
                                type="button"
                                onClick={() => {
                                  onProblemsOpenChange(false);
                                  onJumpProblem(problem);
                                }}
                                className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent"
                              >
                                <span className="flex items-start gap-1.5">
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      "mt-1 size-1.5 shrink-0 rounded-full",
                                      group.dotClass,
                                    )}
                                  />
                                  <span className="line-clamp-2 text-foreground">
                                    {problem.message}
                                  </span>
                                </span>
                                {problem.file || problem.page !== undefined ? (
                                  <span className="flex items-center justify-between pl-3 text-[11px] text-muted-foreground">
                                    <span className="truncate font-mono">
                                      {problem.file ?? ""}
                                      {problem.line ? `:${problem.line}` : ""}
                                    </span>
                                    {problem.page !== undefined ? (
                                      <span className="shrink-0 tabular-nums">
                                        {gt`p. ${{ page: String(problem.page + 1) }}`}
                                      </span>
                                    ) : null}
                                  </span>
                                ) : null}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                </div>
              )}
            </div>
          </PopoverPopup>
        </Popover>

        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-compile-button
              data-state={buildState.status}
              aria-label={compileLabel}
              aria-busy={isBuilding}
              disabled={isBuilding}
              onClick={onCompile}
            >
              {isBuilding ? (
                <Loader2Icon className="size-4 animate-spin text-primary" />
              ) : (
                <PlayIcon
                  className={cn(
                    "size-4 fill-current",
                    isFailed ? "text-destructive" : "text-emerald-600 dark:text-emerald-400",
                  )}
                />
              )}
            </Button>
          }
          label={compileLabel}
          side="bottom"
        />

        <span className="hidden sm:inline-flex">
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-panels-toggle
                aria-label={panelToggleLabel}
                aria-expanded={!panelsHidden}
                onClick={onTogglePanels}
              >
                {panelsHidden ? (
                  <PanelRightOpenIcon className="size-4" />
                ) : (
                  <PanelRightCloseIcon className="size-4" />
                )}
              </Button>
            }
            label={panelToggleLabel}
            side="bottom"
          />
        </span>
      </div>
    </header>
  );
}
