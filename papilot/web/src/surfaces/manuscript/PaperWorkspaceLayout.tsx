import { T, useGT } from "gt-react";
import {
  BookOpenIcon,
  CheckIcon,
  Code2Icon,
  FileDiffIcon,
  FileTextIcon,
  HistoryIcon,
  MessageSquareIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "~/components/ui/empty";
import { useComposerDraftStore } from "~/composerDraftStore";
import type { ThreadLayoutProps } from "~/extensions/threadLayout";
import { cn } from "~/lib/utils";
import {
  putNoteInComposer,
  removeNoteFromComposer,
  syncNotesInComposer,
} from "../../client/noteComposer";
import { useRecompileAfterRuns } from "../../client/recompileAfterRuns";
import { getRpcManuscriptClient } from "../../client/rpcManuscriptClient";
import {
  getActiveManuscriptClient,
  subscribeActiveManuscriptClient,
  type AnnotationColorGroup,
  type BuildProblem,
  type CreateAnnotationInput,
  type ManuscriptAnnotation,
  type ManuscriptClient,
  type ManuscriptRect,
  type OutlineItem,
} from "../../client/manuscriptClient";
import {
  chatTab,
  frontTab,
  groupOf,
  HISTORY,
  LIBRARY,
  NEW_TASK,
  PanelGroups,
  SOURCE,
  usePanelLayout,
  type PanelTab,
} from "../../layout";
import {
  ManuscriptPdfViewer,
  type ManuscriptPdfHandle,
  type PdfJumpDestination,
} from "./ManuscriptPdfViewer";
import { ManuscriptTopBar, type ManuscriptMode } from "./ManuscriptTopBar";
import { CompactToolGroup, PdfToolRail } from "./PdfToolRail";
import {
  EMPTY_SCOPED_HISTORY,
  hasOpenModalDialog,
  isEditableTarget,
  pdfToolAriaKeyshortcuts,
  popScopedRedo,
  popScopedUndo,
  PRESET_STAMPS,
  pushScopedHistory,
  readScopedHistory,
  resolveToolShortcut,
  ScopedOperationQueue,
  updateScopedHistoryAnnotation,
  type PdfTool,
  type ScopedAnnotationHistoryStore,
} from "./toolRailLogic";

export interface PaperWorkspaceLayoutProps extends Omit<ThreadLayoutProps, "chatInstanceKey"> {
  readonly chatInstanceKey?: string | undefined;
  readonly client?: ManuscriptClient | undefined;
  readonly storageKey?: string | undefined;
  readonly onToggleSidebar?: (() => void) | undefined;
  readonly initialMode?: ManuscriptMode | undefined;
  readonly initialOpenPanels?: ReadonlyArray<"source" | "library" | "history"> | undefined;
}

// The server's client for the thread's environment and checkout, unless one was set explicitly.
// A draft has no thread yet, so its environment comes from the draft session and it builds the
// project root.
function useActiveClient(
  override: ManuscriptClient | undefined,
  target: ThreadLayoutProps["target"],
): ManuscriptClient | null {
  const registered = useSyncExternalStore(
    subscribeActiveManuscriptClient,
    getActiveManuscriptClient,
    getActiveManuscriptClient,
  );
  const draftEnvironmentId = useComposerDraftStore((store) =>
    target.kind === "draft"
      ? (store.getDraftSession(target.draftId)?.environmentId ??
        store.getPromotedDraftRedirect(target.draftId)?.environmentId ??
        null)
      : null,
  );
  const environmentId =
    target.kind === "server" ? target.threadRef.environmentId : draftEnvironmentId;
  return (
    override ??
    registered ??
    (environmentId !== null
      ? getRpcManuscriptClient(
          environmentId,
          target.kind === "server" ? target.threadRef.threadId : null,
        )
      : null)
  );
}

function resolveThreadKey(target: ThreadLayoutProps["target"]): string {
  return target.kind === "server" ? target.threadRef.threadId : target.draftId;
}

function extraPanelTabId(panel: "source" | "library" | "history"): string {
  if (panel === "source") return SOURCE;
  if (panel === "library") return LIBRARY;
  return HISTORY;
}

export function PaperWorkspaceLayout(props: PaperWorkspaceLayoutProps) {
  const client = useActiveClient(props.client, props.target);
  if (client === null) {
    return (
      <Empty className="h-full flex-1">
        <EmptyHeader>
          <EmptyTitle>
            <T>No paper to show</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>This thread is not connected to an environment yet.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return <PaperWorkspace {...props} client={client} />;
}

function PaperWorkspace(props: PaperWorkspaceLayoutProps & { readonly client: ManuscriptClient }) {
  const gt = useGT();
  const {
    chat,
    target,
    projectId,
    threadTitle,
    chatInstanceKey,
    client,
    storageKey,
    onToggleSidebar,
    initialMode = "pdf",
    initialOpenPanels,
  } = props;

  const backgroundThread = use(BackgroundThreadContext);
  const currentThreadKey = chatInstanceKey ?? resolveThreadKey(target);
  const currentChatTabId = chatTab(currentThreadKey);

  const panels = usePanelLayout({
    ...(storageKey !== undefined ? { storageKey } : {}),
    initialChatTab: currentChatTabId,
    ...(initialOpenPanels && initialOpenPanels.length > 0
      ? { initialTabs: initialOpenPanels.map(extraPanelTabId) }
      : {}),
  });

  const [mode, setMode] = useState<ManuscriptMode>(initialMode);
  const [tool, setTool] = useState<PdfTool>("select");
  const [spaceHand, setSpaceHand] = useState(false);
  const [group, setGroup] = useState<AnnotationColorGroup | null>(null);
  const [lockedStamp, setLockedStamp] = useState<number | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [problemsOpen, setProblemsOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [outlineState, setOutlineState] = useState<{
    readonly client: ManuscriptClient;
    readonly projectId: string | null;
    readonly items: ReadonlyArray<OutlineItem>;
  } | null>(null);
  const [pendingDestination, setPendingDestination] = useState<PdfJumpDestination | null>(null);
  const [flashTarget, setFlashTarget] = useState<{
    readonly page: number;
    readonly rect: ManuscriptRect;
  } | null>(null);
  const nextDestinationIdRef = useRef(1);
  const [pdfFetch, setPdfFetch] = useState<{
    readonly client: ManuscriptClient;
    readonly key: string;
    readonly bytes: ArrayBuffer | null;
    readonly error: string | null;
  } | null>(null);
  const buildState = useSyncExternalStore(
    (listener) => client.subscribeBuildState(projectId, listener),
    () => client.getBuildState(projectId),
    () => client.getBuildState(projectId),
  );
  const annotations = useSyncExternalStore(
    (listener) => client.subscribeAnnotations(projectId, listener),
    () => client.listAnnotations(projectId),
    () => client.listAnnotations(projectId),
  );
  // A detached note's text is gone from the latest build; drawing it would point at the wrong place.
  const placedAnnotations = annotations.filter((note) => !note.detached);
  const pdfFetchKey = `${projectId ?? ""}:${buildState.buildKey ?? ""}`;
  const pdfMatchesClient =
    pdfFetch !== null && pdfFetch.client === client && pdfFetch.key === pdfFetchKey;
  // A build that failed before ever producing a PDF has nothing to open; the viewer's build
  // banner carries its error.
  const noPdfToOpen = buildState.buildKey === null && buildState.status === "failed";
  const pdfLoading = !pdfMatchesClient && !noPdfToOpen;
  const pdfBytes = pdfMatchesClient ? pdfFetch.bytes : null;
  const pdfLoadError = pdfMatchesClient ? pdfFetch.error : null;
  const outline =
    outlineState !== null && outlineState.client === client && outlineState.projectId === projectId
      ? outlineState.items
      : [];

  const [historyStore, setHistoryStore] =
    useState<ScopedAnnotationHistoryStore>(EMPTY_SCOPED_HISTORY);
  const historyStoreRef = useRef<ScopedAnnotationHistoryStore>(EMPTY_SCOPED_HISTORY);
  const operationQueueRef = useRef<ScopedOperationQueue | null>(null);
  const activeHistory = readScopedHistory(historyStore, client, projectId);
  const sourceTabOpen = groupOf(panels.layout, SOURCE) !== undefined;
  const libraryTabOpen = groupOf(panels.layout, LIBRARY) !== undefined;
  const historyTabOpen = groupOf(panels.layout, HISTORY) !== undefined;
  const [isDesktopDock, setIsDesktopDock] = useState(
    () => typeof window === "undefined" || window.matchMedia("(min-width: 768px)").matches,
  );
  const [isPhone, setIsPhone] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 680px)").matches,
  );
  const [mobileSurface, setMobileSurface] = useState<"pdf" | "chat">("pdf");
  const pdfCovered =
    isDesktopDock &&
    !panels.hidden &&
    panels.filled !== null &&
    panels.layout.groups.some((entry) => entry.id === panels.filled);
  const pdfSurfaceVisible =
    !backgroundThread && mode === "pdf" && !pdfCovered && (!isPhone || mobileSurface === "pdf");
  useRecompileAfterRuns(client, projectId, target, pdfSurfaceVisible);
  const knownTabIds = new Set<string>([
    NEW_TASK,
    currentChatTabId,
    ...(sourceTabOpen ? [SOURCE] : []),
    ...(libraryTabOpen ? [LIBRARY] : []),
    ...(historyTabOpen ? [HISTORY] : []),
  ]);
  const chatGroup = panels.layout.groups.find((entry) => entry.tabs.includes(currentChatTabId));
  const chatSelectedInDesktop =
    chatGroup !== undefined &&
    frontTab(chatGroup, (tab) => knownTabIds.has(tab)) === currentChatTabId &&
    (!pdfCovered || panels.filled === chatGroup.id);
  const firstGroup = panels.layout.groups[0];
  const singleSelectedTab = knownTabIds.has(panels.active)
    ? panels.active
    : firstGroup !== undefined
      ? (frontTab(firstGroup, (tab) => knownTabIds.has(tab)) ?? NEW_TASK)
      : NEW_TASK;
  const chatSelectedInSingle = singleSelectedTab === currentChatTabId;
  const chatVisible =
    !backgroundThread &&
    (isDesktopDock
      ? !panels.hidden && chatSelectedInDesktop
      : isPhone
        ? mobileSurface === "chat" && chatSelectedInSingle
        : !panels.hidden && chatSelectedInSingle);
  if (backgroundThread && spaceHand) {
    setSpaceHand(false);
  }

  const pdfRef = useRef<ManuscriptPdfHandle>(null);
  const manuscriptSurfaceRef = useRef<HTMLElement>(null);

  const composerTargetRef = useRef(target);
  useLayoutEffect(() => {
    composerTargetRef.current = target;
  });
  // The note stream drives the composer's chips, so a note deleted or edited anywhere (undo,
  // another thread) can't linger in this draft.
  useEffect(
    () =>
      client.subscribeAnnotations(projectId, (notes) =>
        syncNotesInComposer(composerTargetRef.current, notes),
      ),
    [client, projectId],
  );

  useEffect(() => {
    if (!flashTarget) return;
    const timer = setTimeout(() => setFlashTarget(null), 2000);
    return () => clearTimeout(timer);
  }, [flashTarget]);

  useEffect(() => {
    const desktopQuery = window.matchMedia("(min-width: 768px)");
    const phoneQuery = window.matchMedia("(max-width: 680px)");
    const sync = () => {
      setIsDesktopDock(desktopQuery.matches);
      setIsPhone(phoneQuery.matches);
    };
    sync();
    desktopQuery.addEventListener("change", sync);
    phoneQuery.addEventListener("change", sync);
    return () => {
      desktopQuery.removeEventListener("change", sync);
      phoneQuery.removeEventListener("change", sync);
    };
  }, []);

  const { reveal } = panels;
  useEffect(() => {
    reveal(currentChatTabId, { preserveHidden: true });
  }, [currentChatTabId, reveal]);

  // Headings are placed on pages through SyncTeX, so each new build can move them.
  const outlineBuildKey = buildState.buildKey;
  useEffect(() => {
    let alive = true;
    void client.getOutline(projectId, outlineBuildKey).then((items) => {
      if (alive && items.length > 0) {
        setOutlineState({ client, projectId, items });
      }
    });
    return () => {
      alive = false;
    };
  }, [client, projectId, outlineBuildKey]);

  useEffect(() => {
    // No build has landed yet (first compile, or before the first snapshot): stay loading.
    if (buildState.buildKey === null) return;
    let cancelled = false;
    void client
      .loadPdfBytes(projectId, buildState.buildKey)
      .then((bytes) => {
        if (cancelled) return;
        setPdfFetch({ client, key: pdfFetchKey, bytes, error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setPdfFetch({
          client,
          key: pdfFetchKey,
          bytes: null,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [client, projectId, buildState.buildKey, pdfFetchKey]);

  const applyHistoryUpdate = (
    updater: (current: ScopedAnnotationHistoryStore) => ScopedAnnotationHistoryStore,
  ) => {
    const next = updater(historyStoreRef.current);
    historyStoreRef.current = next;
    setHistoryStore(next);
  };

  const enqueueScoped = <T,>(
    targetClient: ManuscriptClient,
    targetProjectId: string | null,
    task: () => Promise<T>,
  ): Promise<T> => {
    let queue = operationQueueRef.current;
    if (queue === null) {
      queue = new ScopedOperationQueue();
      operationQueueRef.current = queue;
    }
    return queue.enqueue(targetClient, targetProjectId, task);
  };

  const handleCreateAnnotation = (input: CreateAnnotationInput) => {
    const originClient = client;
    const originProjectId = projectId;
    return enqueueScoped(originClient, originProjectId, async () => {
      const created = await originClient.createAnnotation(originProjectId, input);
      putNoteInComposer(target, created);
      applyHistoryUpdate((current) =>
        pushScopedHistory(current, originClient, originProjectId, {
          kind: "create",
          annotation: created,
        }),
      );
    });
  };

  const handleUpdateAnnotation = (id: string, comment: string) => {
    const originClient = client;
    const originProjectId = projectId;
    return enqueueScoped(originClient, originProjectId, async () => {
      const updated = await originClient.updateAnnotation(originProjectId, id, { comment });
      if (updated !== null) {
        // The reply is the note as made; where it sits on this build comes from the stream.
        const placed = originClient.listAnnotations(originProjectId).find((note) => note.id === id);
        putNoteInComposer(target, placed ? { ...placed, comment: updated.comment } : updated);
        applyHistoryUpdate((current) =>
          updateScopedHistoryAnnotation(current, originClient, originProjectId, updated),
        );
      }
    });
  };

  const handleDeleteAnnotation = (annotation: ManuscriptAnnotation) => {
    const originClient = client;
    const originProjectId = projectId;
    return enqueueScoped(originClient, originProjectId, async () => {
      const removed = await originClient.deleteAnnotation(originProjectId, annotation.id);
      if (!removed) return;
      removeNoteFromComposer(target, annotation.id);
      applyHistoryUpdate((current) =>
        pushScopedHistory(current, originClient, originProjectId, {
          kind: "delete",
          annotation,
        }),
      );
    });
  };

  const handleUndo = () => {
    const originClient = client;
    const originProjectId = projectId;
    void enqueueScoped(originClient, originProjectId, async () => {
      const { entry } = popScopedUndo(historyStoreRef.current, originClient, originProjectId);
      if (!entry) return;
      const latestSnapshot =
        entry.kind === "create"
          ? (originClient
              .listAnnotations(originProjectId)
              .find((item) => item.id === entry.annotation.id) ?? entry.annotation)
          : entry.annotation;
      let confirmed = false;
      try {
        if (entry.kind === "create") {
          confirmed = await originClient.deleteAnnotation(originProjectId, entry.annotation.id);
        } else {
          await originClient.restoreAnnotation(originProjectId, entry.annotation);
          confirmed = true;
        }
      } catch {
        confirmed = false;
      }
      if (!confirmed) return;
      applyHistoryUpdate((current) => {
        const synced =
          latestSnapshot !== entry.annotation
            ? updateScopedHistoryAnnotation(current, originClient, originProjectId, latestSnapshot)
            : current;
        return popScopedUndo(synced, originClient, originProjectId).next;
      });
    });
  };

  const handleRedo = () => {
    const originClient = client;
    const originProjectId = projectId;
    void enqueueScoped(originClient, originProjectId, async () => {
      const { entry } = popScopedRedo(historyStoreRef.current, originClient, originProjectId);
      if (!entry) return;
      let confirmed = false;
      try {
        if (entry.kind === "create") {
          await originClient.restoreAnnotation(originProjectId, entry.annotation);
          confirmed = true;
        } else {
          confirmed = await originClient.deleteAnnotation(originProjectId, entry.annotation.id);
        }
      } catch {
        confirmed = false;
      }
      if (!confirmed) return;
      applyHistoryUpdate((current) => popScopedRedo(current, originClient, originProjectId).next);
    });
  };

  const openExtraPanel = (panel: "source" | "library" | "history") => {
    panels.reveal(extraPanelTabId(panel), { show: true });
    if (isPhone) setMobileSurface("chat");
  };

  const closeExtraPanel = (panel: "source" | "library" | "history") => {
    panels.close(extraPanelTabId(panel));
  };

  const handleExportPdf = () => {
    if (!pdfBytes) return;
    const blob = new Blob([pdfBytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "manuscript.pdf";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const queueJumpToPage = (pageNumber: number, rect?: ManuscriptRect) => {
    const id = nextDestinationIdRef.current++;
    setMode("pdf");
    setPendingDestination({ id, page: pageNumber, ...(rect ? { rect } : {}) });
    if (rect) {
      setFlashTarget({ page: Math.max(0, pageNumber - 1), rect });
    }
  };

  const handleJumpProblem = (problem: BuildProblem) => {
    if (problem.page !== undefined) {
      queueJumpToPage(problem.page + 1, problem.rect);
      return;
    }
    setMode("pdf");
  };

  const shortcutStateRef = useRef({
    tool,
    lockedStamp,
    mode,
    findOpen,
    pdfSurfaceVisible,
    handleUndo,
    handleRedo,
    openExtraPanel,
  });
  useLayoutEffect(() => {
    shortcutStateRef.current = {
      tool,
      lockedStamp,
      mode,
      findOpen,
      pdfSurfaceVisible,
      handleUndo,
      handleRedo,
      openExtraPanel,
    };
  });

  useEffect(() => {
    if (backgroundThread) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const state = shortcutStateRef.current;
      if (
        !state.pdfSurfaceVisible ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        hasOpenModalDialog(document)
      ) {
        return;
      }

      const manuscriptEl = manuscriptSurfaceRef.current;
      if (
        manuscriptEl === null ||
        !manuscriptEl.isConnected ||
        manuscriptEl.closest("[inert],[hidden]") !== null ||
        manuscriptEl.getClientRects().length === 0
      ) {
        return;
      }

      const targetElement = event.target instanceof Element ? event.target : null;
      const inDockedPanel =
        targetElement?.closest(".papilot-panel-group, [data-chat-docked]") !== null &&
        targetElement !== null;
      if (inDockedPanel) return;

      const inManuscript =
        event.target === window ||
        event.target === document.body ||
        event.target === document.documentElement ||
        (event.target instanceof Node && manuscriptEl.contains(event.target));
      if (!inManuscript) return;

      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        if (state.mode !== "pdf") return;
        const inPdfFindBar = targetElement?.closest("[data-pdf-find-bar]") !== null;
        if (isEditableTarget(event.target) && !inPdfFindBar) return;
        event.preventDefault();
        event.stopPropagation();
        if (state.findOpen) {
          pdfRef.current?.focusFind();
        } else {
          setFindOpen(true);
        }
        return;
      }

      if (isEditableTarget(event.target)) return;

      const isButtonTarget =
        targetElement !== null && Boolean(targetElement.closest('button, a, [role="button"]'));
      const action = resolveToolShortcut(event, {
        tool: state.tool,
        lockedStamp: state.lockedStamp,
        stampCount: PRESET_STAMPS.length,
        sourceToolEnabled: true,
        isButtonTarget,
      });
      if (!action) return;

      event.preventDefault();
      switch (action.kind) {
        case "tool":
          setTool(action.tool);
          if (action.tool === "source") {
            state.openExtraPanel("source");
          }
          break;
        case "hand-hold":
          setSpaceHand(true);
          break;
        case "reset":
          setLockedStamp(null);
          setTool("select");
          break;
        case "stamp-lock":
          setLockedStamp(action.slot);
          break;
        case "undo":
          state.handleUndo();
          break;
        case "redo":
          state.handleRedo();
          break;
      }
    };

    const releaseSpace = () => setSpaceHand(false);
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") releaseSpace();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseSpace);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseSpace);
    };
  }, [backgroundThread]);

  const historyActions = {
    canUndo: activeHistory.past.length > 0,
    canRedo: activeHistory.future.length > 0,
    undo: handleUndo,
    redo: handleRedo,
  };

  const panelTabs: PanelTab[] = [
    {
      id: NEW_TASK,
      label: gt`New task`,
      tooltip: gt`New task`,
      icon: <SquarePenIcon className="size-3.5" />,
      pinned: true,
      content: (
        <div className="flex flex-1 flex-col justify-between gap-4 overflow-y-auto p-4">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-foreground">
                <T>New paper task</T>
              </h2>
              <Badge size="sm" variant="secondary">
                {gt`${{ count: String(annotations.length) }} notes`}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Mark passages on the PDF, then open or switch to a task chat to send them to your
                agent.
              </T>
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => openExtraPanel("source")}
              >
                <Code2Icon className="size-3.5" />
                <T>Source editor</T>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => openExtraPanel("library")}
              >
                <BookOpenIcon className="size-3.5" />
                <T>Library</T>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => openExtraPanel("history")}
              >
                <HistoryIcon className="size-3.5" />
                <T>History</T>
              </Button>
            </div>
          </div>

          {annotations.length > 0 ? (
            <div className="flex flex-col gap-2 border-t border-border pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Notes on the PDF</T>
              </span>
              <ul className="flex flex-col gap-1.5">
                {annotations.map((note, idx) => (
                  <li
                    key={note.id}
                    className="rounded-lg border border-border bg-muted/40 p-2.5 text-xs"
                  >
                    <div className="mb-1 flex items-center gap-1.5 text-muted-foreground">
                      <span className="inline-flex size-4 items-center justify-center rounded-full bg-amber-500/20 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                        {idx + 1}
                      </span>
                      <span>
                        {note.detached
                          ? gt`Text not found in the latest build`
                          : gt`Page ${{ page: String(note.page + 1) }}`}
                      </span>
                    </div>
                    {note.quote ? (
                      <p className="mb-1 line-clamp-1 italic text-muted-foreground">{note.quote}</p>
                    ) : null}
                    <p className="text-foreground">{note.comment}</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ),
    },
    {
      id: currentChatTabId,
      label: threadTitle?.trim() || gt`Chat`,
      tooltip: threadTitle?.trim() || gt`Chat`,
      icon: <MessageSquareIcon className="size-3.5" />,
      keep: true,
      content: (
        <BackgroundThreadContext value={backgroundThread || !chatVisible}>
          <div className="flex min-h-0 flex-1 flex-col">{chat}</div>
        </BackgroundThreadContext>
      ),
    },
    ...(sourceTabOpen
      ? [
          {
            id: SOURCE,
            label: gt`Source`,
            tooltip: gt`LaTeX source editor`,
            icon: <Code2Icon className="size-3.5" />,
            onClose: () => closeExtraPanel("source"),
            content: (
              <Empty className="flex-1">
                <EmptyHeader>
                  <EmptyTitle>
                    <T>LaTeX source editor</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Bidirectional SyncTeX editing with CodeMirror will attach to this panel in
                      Phase 3.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Badge variant="secondary">main.tex</Badge>
                </EmptyContent>
              </Empty>
            ),
          } satisfies PanelTab,
        ]
      : []),
    ...(libraryTabOpen
      ? [
          {
            id: LIBRARY,
            label: gt`Library`,
            tooltip: gt`Literature library`,
            icon: <BookOpenIcon className="size-3.5" />,
            onClose: () => closeExtraPanel("library"),
            content: (
              <Empty className="flex-1">
                <EmptyHeader>
                  <EmptyTitle>
                    <T>Literature library</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      BibTeX verification, Zotero sync, and citation evidence checks will connect
                      here in Phase 4.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ),
          } satisfies PanelTab,
        ]
      : []),
    ...(historyTabOpen
      ? [
          {
            id: HISTORY,
            label: gt`History`,
            tooltip: gt`Paper history`,
            icon: <HistoryIcon className="size-3.5" />,
            onClose: () => closeExtraPanel("history"),
            content: (
              <Empty className="flex-1">
                <EmptyHeader>
                  <EmptyTitle>
                    <T>Paper version history</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Commit timeline and visual PDF-to-PDF version comparisons will connect here in
                      Phase 3.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ),
          } satisfies PanelTab,
        ]
      : []),
  ];

  const activePdfKeyshortcuts = pdfSurfaceVisible ? pdfToolAriaKeyshortcuts(tool) : undefined;

  const mainArea = (
    <section
      ref={manuscriptSurfaceRef}
      data-papilot-manuscript-workspace
      aria-label={gt`Manuscript workspace`}
      aria-keyshortcuts={activePdfKeyshortcuts}
      data-active-surface-keyshortcuts={activePdfKeyshortcuts}
      className="papilot-manuscript-main flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <ManuscriptTopBar
        mode={mode}
        onModeChange={setMode}
        changeCount={{ reviewed: 0, total: Math.max(1, annotations.length) }}
        buildState={buildState}
        outline={outline}
        currentPage={currentPage}
        onSelectOutline={(item) => {
          queueJumpToPage(item.page);
        }}
        onOpenHistory={() => openExtraPanel("history")}
        onExportPdf={handleExportPdf}
        onCompile={() => {
          void client.compile(projectId);
        }}
        onJumpProblem={handleJumpProblem}
        panelsHidden={panels.hidden}
        onTogglePanels={() => {
          if (isPhone) {
            setMobileSurface((current) => (current === "pdf" ? "chat" : "pdf"));
            return;
          }
          panels.setHidden(!panels.hidden);
        }}
        findOpen={findOpen}
        onToggleFind={() => setFindOpen((open) => !open)}
        onToggleSidebar={onToggleSidebar}
        sidebarInset={!isPhone}
        problemsOpen={problemsOpen}
        onProblemsOpenChange={setProblemsOpen}
        compactTools={
          mode === "pdf" ? (
            <CompactToolGroup
              tool={tool}
              onTool={(next) => {
                setTool(next);
                if (next === "source") openExtraPanel("source");
              }}
              history={historyActions}
            />
          ) : null
        }
      />

      {mode === "changes" ? (
        <div
          data-manuscript-changes-view
          className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center overflow-auto bg-muted/50 p-6 dark:bg-zinc-950/75"
        >
          <div className="w-full max-w-2xl overflow-hidden rounded-xl border border-primary/40 bg-card shadow-sm">
            <div className="flex items-center justify-between border-b border-primary/20 bg-primary/10 px-4 py-2 text-xs">
              <div className="flex items-center gap-2">
                <FileDiffIcon className="size-3.5 text-primary" />
                <span className="font-semibold text-foreground">
                  <T>Change 1</T>
                </span>
                <span className="font-mono text-muted-foreground">main.tex:19</span>
              </div>
              <div className="flex items-center gap-1">
                <Button type="button" variant="ghost" size="icon-xs" aria-label={gt`Accept change`}>
                  <CheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                </Button>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={gt`Reject change`}>
                  <XIcon className="size-3.5 text-destructive" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`Inspect LaTeX source`}
                  onClick={() => openExtraPanel("source")}
                >
                  <Code2Icon className="size-3.5" />
                </Button>
              </div>
            </div>
            <div className="divide-y divide-border text-sm">
              <div className="flex items-start justify-between gap-4 bg-rose-500/10 px-4 py-3">
                <p className="font-serif text-foreground">
                  <T>Write on the page your readers will see, then hunt in source.</T>
                </p>
                <span className="shrink-0 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                  <T>Before</T>
                </span>
              </div>
              <div className="flex items-start justify-between gap-4 bg-emerald-500/10 px-4 py-3">
                <p className="font-serif text-foreground">
                  <T>
                    Write on the page your readers will see. Review every edit typeset in place.
                  </T>
                </p>
                <span className="shrink-0 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                  <T>After</T>
                </span>
              </div>
            </div>
          </div>
          <p className="mt-4 text-xs text-muted-foreground">
            <T>Full visual PDF diff review connects in Phase 2.</T>
          </p>
        </div>
      ) : (
        <ManuscriptPdfViewer
          ref={pdfRef}
          scope={{ client, projectId }}
          pdfBytes={pdfBytes}
          loading={pdfLoading}
          loadError={pdfLoadError}
          buildState={buildState}
          tool={tool}
          spaceHand={spaceHand}
          group={group}
          lockedStamp={lockedStamp}
          annotations={placedAnnotations}
          onCreateAnnotation={handleCreateAnnotation}
          onUpdateAnnotation={handleUpdateAnnotation}
          onDeleteAnnotation={handleDeleteAnnotation}
          onOutlineLoaded={(items) => {
            setOutlineState({ client, projectId, items });
          }}
          onPageChange={setCurrentPage}
          onOpenProblems={() => setProblemsOpen(true)}
          findOpen={findOpen}
          onFindOpenChange={setFindOpen}
          pendingDestination={pendingDestination}
          onDestinationApplied={(id) => {
            setPendingDestination((current) => (current?.id === id ? null : current));
          }}
          flashTarget={flashTarget}
          rail={
            <PdfToolRail
              tool={spaceHand ? "hand" : tool}
              onTool={(next) => {
                setTool(next);
                if (next === "source") openExtraPanel("source");
              }}
              group={group}
              onGroup={setGroup}
              lockedStamp={lockedStamp}
              onLockStamp={setLockedStamp}
              history={historyActions}
            />
          }
        />
      )}
    </section>
  );

  return (
    <div
      data-papilot-workspace
      data-mobile-surface={isPhone ? mobileSurface : undefined}
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {isPhone ? (
        <div className="flex h-10 shrink-0 items-center justify-center border-b border-border bg-background px-3">
          <div
            role="group"
            aria-label={gt`Workspace view`}
            className="inline-grid grid-cols-2 rounded-lg bg-muted p-0.5"
          >
            <button
              type="button"
              aria-pressed={mobileSurface === "pdf"}
              onClick={() => setMobileSurface("pdf")}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium",
                mobileSurface === "pdf"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground",
              )}
            >
              <FileTextIcon className="size-3.5" />
              <span>PDF</span>
            </button>
            <button
              type="button"
              aria-pressed={mobileSurface === "chat"}
              onClick={() => setMobileSurface("chat")}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium",
                mobileSurface === "chat"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground",
              )}
            >
              <MessageSquareIcon className="size-3.5" />
              <span>
                <T>Chat</T>
              </span>
            </button>
          </div>
        </div>
      ) : null}

      <PanelGroups
        panels={panels}
        tabs={panelTabs}
        enabled={isDesktopDock}
        middle={mainArea}
        label={gt`Workspace panels`}
        forceShow={isPhone && mobileSurface === "chat"}
        singlePane={isPhone ? (mobileSurface === "pdf" ? "middle" : "panel") : undefined}
        lead={
          <Button type="button" variant="ghost" size="xs" onClick={() => panels.setFilled(null)}>
            <FileTextIcon className="size-3.5" />
            <T>Show PDF</T>
          </Button>
        }
      />
    </div>
  );
}
