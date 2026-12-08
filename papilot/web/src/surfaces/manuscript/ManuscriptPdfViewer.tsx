import { T, useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Loader2Icon,
  MinusIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { openPdf } from "~/components/files/pdfDocument";
import {
  currentPdfPage,
  PDF_MAX_ZOOM,
  PDF_MIN_ZOOM,
  pdfPageOffsets,
  pdfPageScrollTop,
  pdfPageText,
  pdfPageWidth,
  pdfResizedScrollTop,
  stepPdfZoom,
  visiblePdfPages,
} from "~/components/files/pdfLayout";
import "~/components/files/pdfViewer.css";
import { countPdfFindOccurrences, findPdfPageMatchSlices } from "./pdfFindLogic";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Textarea } from "~/components/ui/textarea";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import type {
  AnnotationColorGroup,
  CreateAnnotationInput,
  ManuscriptAnnotation,
  ManuscriptBuildState,
  ManuscriptRect,
  OutlineItem,
} from "../../client/manuscriptClient";
import { COLOR_GROUPS, PRESET_STAMPS, type PdfTool } from "./toolRailLogic";

const ZOOM_PRESETS = ["page-width", "page-fit", "0.5", "0.75", "1", "1.25", "1.5", "2"] as const;

export interface PdfJumpDestination {
  readonly id: number;
  readonly page: number;
  readonly rect?: ManuscriptRect | undefined;
}

export interface ManuscriptPdfHandle {
  readonly goToPage: (pageNumber: number) => void;
  readonly flashLocation: (pageIndex: number, rect?: ManuscriptRect) => void;
  readonly openFind: () => void;
  readonly focusFind: () => void;
  readonly fitWidth: () => void;
}

function createElementTextRange(element: Element, start: number, end: number): Range | null {
  if (end <= start) return null;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    const len = textNode.data.length;
    if (startNode === null && start <= offset + len) {
      startNode = textNode;
      startOffset = Math.max(0, start - offset);
    }
    if (startNode !== null && end <= offset + len) {
      endNode = textNode;
      endOffset = Math.max(0, end - offset);
      break;
    }
    offset += len;
    current = walker.nextNode();
  }
  if (startNode === null || endNode === null) return null;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function rectToPercentStyle(rect: ManuscriptRect): CSSProperties {
  return {
    left: `${rect[0] * 100}%`,
    top: `${rect[1] * 100}%`,
    width: `${Math.max(0.008, rect[2] - rect[0]) * 100}%`,
    height: `${Math.max(0.008, rect[3] - rect[1]) * 100}%`,
  };
}

function groupBadgeClass(group?: AnnotationColorGroup): string {
  switch (group) {
    case "green":
      return "bg-emerald-500 text-white";
    case "purple":
      return "bg-purple-600 text-white";
    case "orange":
      return "bg-orange-500 text-white";
    case "red":
      return "bg-rose-500 text-white";
    default:
      return "bg-amber-500 text-white";
  }
}

function groupHighlightClass(group?: AnnotationColorGroup, active?: boolean): string {
  switch (group) {
    case "green":
      return active ? "bg-emerald-400/35 ring-1 ring-emerald-500" : "bg-emerald-400/20";
    case "purple":
      return active ? "bg-purple-400/35 ring-1 ring-purple-500" : "bg-purple-400/20";
    case "orange":
      return active ? "bg-orange-400/35 ring-1 ring-orange-500" : "bg-orange-400/20";
    case "red":
      return active ? "bg-rose-400/35 ring-1 ring-rose-500" : "bg-rose-400/20";
    default:
      return active ? "bg-amber-400/35 ring-1 ring-amber-500" : "bg-amber-400/20";
  }
}

function ManuscriptPdfPage(props: {
  readonly document: PDFDocumentProxy;
  readonly index: number;
  readonly width: number;
  readonly query: string;
  readonly activeMatchOccurrence: number | null;
  readonly onRevealMatchElement?: ((element: HTMLElement) => void) | undefined;
  readonly tool: PdfTool;
  readonly scopeClient: unknown;
  readonly scopeProjectId: string | null;
  readonly annotations: ReadonlyArray<{
    readonly annotation: ManuscriptAnnotation;
    readonly number: number;
  }>;
  readonly activeAnnotationId: string | null;
  readonly flashRect: ManuscriptRect | null;
  readonly onSize: (index: number, ratio: number) => void;
  readonly onSelectAnnotation: (annotation: ManuscriptAnnotation) => void;
  readonly onCreateDraft: (draft: {
    readonly page: number;
    readonly rect: ManuscriptRect;
    readonly rects: ReadonlyArray<ManuscriptRect>;
    readonly quote: string;
    readonly kind: "text" | "region" | "point" | "delete";
  }) => void;
}) {
  const gt = useGT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const pageBoxRef = useRef<HTMLDivElement>(null);
  const paintedRef = useRef<PDFDocumentProxy | null>(null);
  const [findHitRects, setFindHitRects] = useState<
    ReadonlyArray<{
      readonly occurrence: number;
      readonly boxes: ReadonlyArray<{ readonly id: string; readonly rect: ManuscriptRect }>;
    }>
  >([]);
  const [regionDraftState, setRegionDraftState] = useState<{
    readonly scopeClient: unknown;
    readonly scopeProjectId: string | null;
    readonly rect: ManuscriptRect;
  } | null>(null);
  const dragStartRef = useRef<{
    readonly scopeClient: unknown;
    readonly scopeProjectId: string | null;
    readonly x: number;
    readonly y: number;
  } | null>(null);

  const {
    document: pdf,
    index,
    width,
    query,
    activeMatchOccurrence,
    onRevealMatchElement,
    onSize,
    scopeClient,
    scopeProjectId,
  } = props;
  const regionDraft =
    regionDraftState !== null &&
    regionDraftState.scopeClient === scopeClient &&
    regionDraftState.scopeProjectId === scopeProjectId
      ? regionDraftState.rect
      : null;
  if (regionDraftState !== null && regionDraft === null) {
    setRegionDraftState(null);
  }

  useEffect(() => {
    let cancelled = false;
    let renderTask:
      | ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]>
      | undefined;
    let textLayer: TextLayer | undefined;
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;

    void (async () => {
      if (paintedRef.current === pdf) {
        await new Promise((resolve) => {
          debounceTimer = setTimeout(resolve, 120);
        });
      }
      if (cancelled) return;
      const page = await pdf.getPage(index + 1);
      loadedPage = page;
      if (cancelled || !canvasRef.current || !textRef.current) {
        page.cleanup();
        return;
      }
      const natural = page.getViewport({ scale: 1 });
      onSize(index, natural.height / natural.width);
      const viewport = page.getViewport({ scale: width / natural.width });
      const dpr = Math.min(
        2,
        window.devicePixelRatio || 1,
        Math.sqrt((8 * 1024 * 1024) / Math.max(1, viewport.width * viewport.height)),
      );
      const buffer = document.createElement("canvas");
      buffer.width = Math.ceil(viewport.width * dpr);
      buffer.height = Math.ceil(viewport.height * dpr);
      renderTask = page.render({
        canvas: buffer,
        viewport,
        transform: [dpr, 0, 0, dpr, 0, 0],
        background: "white",
      });
      textRef.current.replaceChildren();
      textRef.current.style.setProperty("--total-scale-factor", String(viewport.scale));
      textLayer = new TextLayer({
        container: textRef.current,
        viewport,
        textContentSource: page.streamTextContent(),
      });
      const painted = renderTask.promise.then(() => {
        if (cancelled || !canvasRef.current) return;
        canvasRef.current.width = buffer.width;
        canvasRef.current.height = buffer.height;
        canvasRef.current.getContext("2d", { alpha: false })?.drawImage(buffer, 0, 0);
        buffer.width = 0;
        paintedRef.current = pdf;
      });
      await Promise.all([painted, textLayer.render()]);
    })().catch(() => {
      // Cancelled renders reject cleanly when virtualized pages scroll away.
    });

    return () => {
      cancelled = true;
      clearTimeout(debounceTimer);
      renderTask?.cancel();
      textLayer?.cancel();
      void Promise.allSettled([renderTask?.promise]).then(() => loadedPage?.cleanup());
    };
  }, [pdf, index, width, onSize]);

  const findOverlayRef = useRef<HTMLDivElement>(null);
  const onRevealMatchElementRef = useRef(onRevealMatchElement);
  useLayoutEffect(() => {
    onRevealMatchElementRef.current = onRevealMatchElement;
  });

  useEffect(() => {
    const node = textRef.current;
    if (!node) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    const computeHits = () => {
      const pageEl = pageBoxRef.current;
      if (!pageEl) return;
      const pageBox = pageEl.getBoundingClientRect();
      if (pageBox.width <= 0 || pageBox.height <= 0) return;
      const elements = Array.from(node.querySelectorAll('span[role="presentation"], br'));
      const occurrences = findPdfPageMatchSlices(
        elements.map((element) => (element.tagName === "BR" ? "\n" : (element.textContent ?? ""))),
        trimmed,
      );
      const nextHits: Array<{
        readonly occurrence: number;
        readonly boxes: ReadonlyArray<{ readonly id: string; readonly rect: ManuscriptRect }>;
      }> = [];
      occurrences.forEach((slices, occurrence) => {
        const boxes: Array<{ readonly id: string; readonly rect: ManuscriptRect }> = [];
        for (const slice of slices) {
          const element = elements[slice.run];
          if (!element || element.tagName === "BR") continue;
          const range = createElementTextRange(element, slice.start, slice.end);
          if (!range) continue;
          const clientRects = Array.from(range.getClientRects()).filter(
            (r) => r.width > 0.5 && r.height > 0.5,
          );
          clientRects.forEach((rect, part) => {
            boxes.push({
              id: `${occurrence}:${slice.run}:${slice.start}:${part}`,
              rect: [
                clampUnit((rect.left - pageBox.left) / pageBox.width),
                clampUnit((rect.top - pageBox.top) / pageBox.height),
                clampUnit((rect.right - pageBox.left) / pageBox.width),
                clampUnit((rect.bottom - pageBox.top) / pageBox.height),
              ],
            });
          });
        }
        if (boxes.length > 0) {
          nextHits.push({ occurrence, boxes });
        }
      });
      setFindHitRects(nextHits);
    };
    computeHits();
    const mutationObserver = new MutationObserver(computeHits);
    mutationObserver.observe(node, { childList: true, subtree: true });
    const pageEl = pageBoxRef.current;
    const resizeObserver = pageEl ? new ResizeObserver(computeHits) : null;
    if (pageEl && resizeObserver) {
      resizeObserver.observe(pageEl);
    }
    return () => {
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
    };
  }, [query]);

  const activeHitBoxCount =
    activeMatchOccurrence === null
      ? 0
      : (findHitRects.find((hit) => hit.occurrence === activeMatchOccurrence)?.boxes.length ?? 0);

  useEffect(() => {
    if (activeMatchOccurrence === null || activeHitBoxCount === 0) return;
    const overlay = findOverlayRef.current;
    if (!overlay) return;
    const activeEl = overlay.querySelector<HTMLElement>('[data-pdf-find-current="true"]');
    if (activeEl) {
      onRevealMatchElementRef.current?.(activeEl);
    }
  }, [activeMatchOccurrence, activeHitBoxCount]);

  const handleMouseUp = () => {
    if (props.tool !== "note" && props.tool !== "delete" && props.tool !== "magic") {
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !pageBoxRef.current) return;
    const range = selection.getRangeAt(0);
    if (!pageBoxRef.current.contains(range.commonAncestorContainer)) return;
    const quote = selection.toString().trim();
    if (!quote) return;
    const pageBox = pageBoxRef.current.getBoundingClientRect();
    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 1 && r.height > 1,
    );
    if (clientRects.length === 0 || pageBox.width <= 0 || pageBox.height <= 0) return;
    const rects: ManuscriptRect[] = clientRects.map((r) => [
      clampUnit((r.left - pageBox.left) / pageBox.width),
      clampUnit((r.top - pageBox.top) / pageBox.height),
      clampUnit((r.right - pageBox.left) / pageBox.width),
      clampUnit((r.bottom - pageBox.top) / pageBox.height),
    ]);
    const bounding: ManuscriptRect = [
      Math.min(...rects.map((r) => r[0])),
      Math.min(...rects.map((r) => r[1])),
      Math.max(...rects.map((r) => r[2])),
      Math.max(...rects.map((r) => r[3])),
    ];
    selection.removeAllRanges();
    props.onCreateDraft({
      page: index,
      rect: bounding,
      rects,
      quote,
      kind: props.tool === "delete" ? "delete" : "text",
    });
  };

  const handleOverlayPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !pageBoxRef.current) return;
    const box = pageBoxRef.current.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const x = clampUnit((event.clientX - box.left) / box.width);
    const y = clampUnit((event.clientY - box.top) / box.height);
    if (props.tool === "point") {
      event.preventDefault();
      props.onCreateDraft({
        page: index,
        rect: [
          Math.max(0, x - 0.01),
          Math.max(0, y - 0.01),
          Math.min(1, x + 0.01),
          Math.min(1, y + 0.01),
        ],
        rects: [],
        quote: "",
        kind: "point",
      });
      return;
    }
    if (props.tool === "region") {
      event.preventDefault();
      dragStartRef.current = { scopeClient, scopeProjectId, x, y };
      setRegionDraftState({ scopeClient, scopeProjectId, rect: [x, y, x, y] });
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events may not support capture.
      }
    }
  };

  const handleOverlayPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || !pageBoxRef.current) return;
    if (start.scopeClient !== scopeClient || start.scopeProjectId !== scopeProjectId) {
      dragStartRef.current = null;
      setRegionDraftState(null);
      return;
    }
    const box = pageBoxRef.current.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const x = clampUnit((event.clientX - box.left) / box.width);
    const y = clampUnit((event.clientY - box.top) / box.height);
    setRegionDraftState({
      scopeClient,
      scopeProjectId,
      rect: [
        Math.min(start.x, x),
        Math.min(start.y, y),
        Math.max(start.x, x),
        Math.max(start.y, y),
      ],
    });
  };

  const handleOverlayPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    const current = regionDraft;
    setRegionDraftState(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!start || !current) return;
    if (start.scopeClient !== scopeClient || start.scopeProjectId !== scopeProjectId) return;
    if (current[2] - current[0] < 0.015 || current[3] - current[1] < 0.015) return;
    props.onCreateDraft({
      page: index,
      rect: current,
      rects: [current],
      quote: "",
      kind: "region",
    });
  };

  return (
    <div
      ref={pageBoxRef}
      data-pdf-page={index + 1}
      onMouseUp={handleMouseUp}
      className="relative h-full w-full overflow-hidden rounded-xs bg-white shadow-sm ring-1 ring-border/70"
    >
      <canvas
        ref={canvasRef}
        aria-label={gt`Page ${{ number: String(index + 1) }}`}
        className="block h-full w-full"
      />
      <div
        ref={textRef}
        data-pdf-text-layer
        className={cn(
          (props.tool === "hand" || props.tool === "point" || props.tool === "region") &&
            "pointer-events-none",
        )}
      />

      <div
        ref={findOverlayRef}
        data-pdf-find-overlay
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-[5]"
      >
        {(query.trim() ? findHitRects : []).map((hit) => {
          const isCurrent = activeMatchOccurrence === hit.occurrence;
          return hit.boxes.map((box) => (
            <div
              key={box.id}
              data-pdf-find-hit={hit.occurrence}
              data-pdf-find-current={isCurrent ? "true" : undefined}
              style={rectToPercentStyle(box.rect)}
              className={cn(
                "absolute rounded-[2px]",
                isCurrent ? "pdf-find-match-current" : "pdf-find-match",
              )}
            />
          ));
        })}
      </div>

      {props.tool === "region" || props.tool === "point" ? (
        <div
          data-pdf-capture-overlay
          className={cn(
            "absolute inset-0 z-10 cursor-crosshair",
            props.tool === "region" && "touch-none",
          )}
          onPointerDown={handleOverlayPointerDown}
          onPointerMove={handleOverlayPointerMove}
          onPointerUp={handleOverlayPointerUp}
          onPointerCancel={() => {
            dragStartRef.current = null;
            setRegionDraftState(null);
          }}
        />
      ) : null}

      {regionDraft ? (
        <div
          aria-hidden="true"
          style={rectToPercentStyle(regionDraft)}
          className="pointer-events-none absolute z-10 rounded-xs border-2 border-dashed border-primary bg-primary/10"
        />
      ) : null}

      {props.flashRect ? (
        <div
          aria-hidden="true"
          style={rectToPercentStyle(props.flashRect)}
          className="pointer-events-none absolute z-10 rounded-xs bg-amber-400/35 ring-2 ring-amber-500"
        />
      ) : null}

      <div className="pointer-events-none absolute inset-0 z-10">
        {props.annotations.map(({ annotation, number }) => {
          const isActive = annotation.id === props.activeAnnotationId;
          const tagTop = `${((annotation.rect[1] + annotation.rect[3]) / 2) * 100}%`;
          return (
            <div key={annotation.id}>
              {annotation.kind === "point" ? (
                <div
                  aria-hidden="true"
                  style={{
                    left: `${((annotation.rect[0] + annotation.rect[2]) / 2) * 100}%`,
                    top: `${((annotation.rect[1] + annotation.rect[3]) / 2) * 100}%`,
                  }}
                  className={cn(
                    "absolute -ml-1.5 -mt-1.5 size-3 rounded-full ring-2 ring-white",
                    groupBadgeClass(annotation.group),
                  )}
                />
              ) : annotation.kind === "region" ? (
                <div
                  aria-hidden="true"
                  style={rectToPercentStyle(annotation.rect)}
                  className={cn(
                    "absolute rounded-xs border-2",
                    isActive
                      ? "border-primary bg-primary/15"
                      : "border-amber-500/80 bg-amber-400/10",
                  )}
                />
              ) : (
                (annotation.rects.length > 0 ? annotation.rects : [annotation.rect]).map((rect) => (
                  <div
                    key={`${annotation.id}-${rect.join(",")}`}
                    aria-hidden="true"
                    style={rectToPercentStyle(rect)}
                    className={cn(
                      "absolute rounded-xs",
                      annotation.kind === "delete"
                        ? "bg-rose-500/20 after:absolute after:inset-x-0 after:top-1/2 after:h-0.5 after:bg-rose-600"
                        : groupHighlightClass(annotation.group, isActive),
                    )}
                  />
                ))
              )}
              <button
                type="button"
                data-annotation-tag={annotation.id}
                aria-label={gt`Annotation ${{ number: String(number) }}`}
                onClick={() => props.onSelectAnnotation(annotation)}
                style={{ top: tagTop }}
                className={cn(
                  "pointer-events-auto absolute right-2 -translate-y-1/2 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none shadow-xs transition-transform hover:scale-105 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                  annotation.kind === "delete"
                    ? "bg-rose-600 text-white"
                    : groupBadgeClass(annotation.group),
                  isActive && "ring-2 ring-primary ring-offset-1",
                )}
              >
                {number}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface ManuscriptViewerScope {
  readonly client: unknown;
  readonly projectId: string | null;
}

const DEFAULT_VIEWER_SCOPE: ManuscriptViewerScope = {
  client: null,
  projectId: null,
};

interface DraftAnnotationPayload {
  readonly page: number;
  readonly rect: ManuscriptRect;
  readonly rects: ReadonlyArray<ManuscriptRect>;
  readonly quote: string;
  readonly kind: "text" | "region" | "point" | "delete";
}

export function ManuscriptPdfViewer(props: {
  readonly ref?: Ref<ManuscriptPdfHandle>;
  readonly scope?: ManuscriptViewerScope | undefined;
  readonly pdfBytes: ArrayBuffer | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly buildState: ManuscriptBuildState;
  readonly tool: PdfTool;
  readonly spaceHand: boolean;
  readonly group: AnnotationColorGroup | null;
  readonly lockedStamp: number | null;
  readonly annotations: ReadonlyArray<ManuscriptAnnotation>;
  readonly onCreateAnnotation: (input: CreateAnnotationInput) => Promise<void>;
  readonly onUpdateAnnotation: (id: string, comment: string) => Promise<void>;
  readonly onDeleteAnnotation: (annotation: ManuscriptAnnotation) => Promise<void>;
  readonly onOutlineLoaded?: ((outline: ReadonlyArray<OutlineItem>) => void) | undefined;
  readonly onPageChange?: ((pageNumber: number) => void) | undefined;
  readonly onOpenProblems: () => void;
  readonly findOpen: boolean;
  readonly onFindOpenChange: (open: boolean) => void;
  readonly pendingDestination?: PdfJumpDestination | null | undefined;
  readonly onDestinationApplied?: ((id: number) => void) | undefined;
  readonly flashTarget?:
    | { readonly page: number; readonly rect: ManuscriptRect }
    | null
    | undefined;
  readonly rail?: ReactNode;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const {
    ref,
    scope,
    pdfBytes,
    loading,
    loadError,
    buildState,
    tool,
    spaceHand,
    group,
    lockedStamp,
    annotations,
    onCreateAnnotation,
    onUpdateAnnotation,
    onDeleteAnnotation,
    onOutlineLoaded,
    onPageChange,
    onOpenProblems,
    findOpen,
    onFindOpenChange,
    pendingDestination,
    onDestinationApplied,
    flashTarget,
    rail,
  } = props;

  const scrollRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [loadedDoc, setLoadedDoc] = useState<{
    readonly source: ArrayBuffer;
    readonly doc: PDFDocumentProxy;
    readonly pageWidth: number;
    readonly ratios: ReadonlyArray<number>;
  } | null>(null);
  const [renderFailure, setRenderFailure] = useState<{
    readonly source: ArrayBuffer;
    readonly message: string;
  } | null>(null);
  const [ratioOverrides, setRatioOverrides] = useState<{
    readonly source: ArrayBuffer;
    readonly ratios: ReadonlyArray<number>;
  } | null>(null);
  const [zoomMode, setZoomMode] = useState<string>("page-width");
  const [viewport, setViewport] = useState({ width: 760, height: 800 });
  const [scrollTop, setScrollTop] = useState(0);
  const [editingPageInput, setEditingPageInput] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{
    readonly doc: PDFDocumentProxy;
    readonly query: string;
    readonly matches: ReadonlyArray<{
      readonly pageIndex: number;
      readonly pageOccurrence: number;
    }>;
  } | null>(null);
  const [matchIndex, setMatchIndex] = useState(0);
  const [flash, setFlash] = useState<{
    readonly page: number;
    readonly rect: ManuscriptRect;
  } | null>(null);
  const scopeClient = scope?.client ?? DEFAULT_VIEWER_SCOPE.client;
  const scopeProjectId = scope?.projectId ?? DEFAULT_VIEWER_SCOPE.projectId;
  const [editState, setEditState] = useState<{
    readonly scopeClient: unknown;
    readonly scopeProjectId: string | null;
    readonly annotationId: string;
    readonly comment: string;
  } | null>(null);
  const [draftState, setDraftState] = useState<{
    readonly scopeClient: unknown;
    readonly scopeProjectId: string | null;
    readonly draft: DraftAnnotationPayload;
    readonly comment: string;
  } | null>(null);
  const activeDraftState =
    draftState !== null &&
    draftState.scopeClient === scopeClient &&
    draftState.scopeProjectId === scopeProjectId
      ? draftState
      : null;
  if (draftState !== null && activeDraftState === null) {
    setDraftState(null);
  }
  const activeEditState =
    editState !== null &&
    editState.scopeClient === scopeClient &&
    editState.scopeProjectId === scopeProjectId
      ? editState
      : null;
  if (editState !== null && activeEditState === null) {
    setEditState(null);
  }
  const [panning, setPanning] = useState(false);
  const panStateRef = useRef<{
    readonly pointerId: number;
    readonly x: number;
    readonly y: number;
    readonly left: number;
    readonly top: number;
  } | null>(null);

  const effectiveTool: PdfTool = spaceHand ? "hand" : tool;
  const activeLoaded = pdfBytes !== null && loadedDoc?.source === pdfBytes ? loadedDoc : null;
  const pdf = activeLoaded?.doc ?? null;
  const pageWidth = activeLoaded?.pageWidth ?? 612;
  const ratios =
    pdfBytes !== null && ratioOverrides?.source === pdfBytes
      ? ratioOverrides.ratios
      : (activeLoaded?.ratios ?? []);
  const renderError =
    pdfBytes !== null && renderFailure?.source === pdfBytes ? renderFailure.message : null;

  const onOutlineLoadedRef = useRef(onOutlineLoaded);
  useLayoutEffect(() => {
    onOutlineLoadedRef.current = onOutlineLoaded;
  });

  useEffect(() => {
    if (!pdfBytes) return;
    let cancelled = false;
    const task = openPdf(pdfBytes.slice(0));
    void (async () => {
      const doc = await task.promise;
      if (cancelled) {
        await task.destroy();
        return;
      }
      const firstPage = await doc.getPage(1);
      const firstViewport = firstPage.getViewport({ scale: 1 });
      firstPage.cleanup();
      if (cancelled) {
        await task.destroy();
        return;
      }
      const ratio = firstViewport.height / firstViewport.width;
      setLoadedDoc({
        source: pdfBytes,
        doc,
        pageWidth: firstViewport.width,
        ratios: Array.from({ length: doc.numPages }, () => ratio),
      });

      const rawOutline = await doc.getOutline().catch(() => null);
      if (!cancelled && rawOutline && rawOutline.length > 0 && onOutlineLoadedRef.current) {
        const items: OutlineItem[] = [];
        const walk = async (
          nodes: NonNullable<typeof rawOutline>,
          level: number,
        ): Promise<void> => {
          for (const node of nodes) {
            let pageNum = 1;
            try {
              const dest =
                typeof node.dest === "string" ? await doc.getDestination(node.dest) : node.dest;
              if (Array.isArray(dest) && dest[0]) {
                const refTarget = dest[0];
                const idx = Number.isInteger(refTarget)
                  ? (refTarget as number)
                  : await doc.getPageIndex(
                      refTarget as Parameters<PDFDocumentProxy["getPageIndex"]>[0],
                    );
                pageNum = idx + 1;
              }
            } catch {
              pageNum = 1;
            }
            items.push({
              id: `outline-${items.length}`,
              title: node.title,
              page: pageNum,
              level,
            });
            if (node.items && node.items.length > 0) {
              await walk(node.items, level + 1);
            }
          }
        };
        await walk(rawOutline, 0);
        if (!cancelled && items.length > 0) {
          onOutlineLoadedRef.current?.(items);
        }
      }
    })().catch((cause: unknown) => {
      if (!cancelled) {
        setRenderFailure({
          source: pdfBytes,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    });

    return () => {
      cancelled = true;
      void task.destroy().catch(() => undefined);
    };
  }, [pdfBytes]);

  useLayoutEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    const measure = () => {
      setViewport({ width: host.clientWidth || 760, height: host.clientHeight || 800 });
    };
    measure();
    return observeResize(host, measure);
  }, []);

  const numericZoom =
    zoomMode === "page-width"
      ? null
      : zoomMode === "page-fit"
        ? Math.max(
            PDF_MIN_ZOOM,
            Math.min(
              PDF_MAX_ZOOM,
              Math.min(
                (viewport.width - 32) / Math.max(1, pageWidth),
                (viewport.height - 32) / Math.max(1, pageWidth * (ratios[0] ?? 1.294)),
              ),
            ),
          )
        : Number.isFinite(Number(zoomMode))
          ? Math.max(PDF_MIN_ZOOM, Math.min(PDF_MAX_ZOOM, Number(zoomMode)))
          : null;

  const fitWidthBudget =
    viewport.width >= 681
      ? Math.min(940, Math.max(240, viewport.width - 104))
      : Math.max(240, viewport.width - 16);
  const { scale, width } = pdfPageWidth(fitWidthBudget, pageWidth, numericZoom);
  const offsets = pdfPageOffsets(ratios, width);
  const offsetsRef = useRef(offsets);
  useLayoutEffect(() => {
    offsetsRef.current = offsets;
  });
  const totalHeight = offsets[offsets.length - 1] ?? 0;
  const pageCount = pdf?.numPages ?? 0;
  const activePageIndex = pageCount > 0 ? currentPdfPage(offsets, pageCount, scrollTop) : 0;
  const activePageNumber = activePageIndex + 1;
  const pageInput = editingPageInput ?? String(activePageNumber);
  const visible = visiblePdfPages(ratios, offsets, scrollTop, viewport.height);

  const lastLayoutRef = useRef<{ readonly doc: PDFDocumentProxy; readonly width: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const host = scrollRef.current;
    const prev = lastLayoutRef.current;
    if (pdf && host && prev && prev.doc === pdf && prev.width !== width && ratios.length > 0) {
      host.scrollTop = pdfResizedScrollTop(
        ratios,
        { top: host.scrollTop, width: prev.width },
        width,
      );
    }
    lastLayoutRef.current = pdf ? { doc: pdf, width } : null;
  }, [pdf, width, ratios]);

  const onDestinationAppliedRef = useRef(onDestinationApplied);
  useLayoutEffect(() => {
    onDestinationAppliedRef.current = onDestinationApplied;
  });
  const appliedDestinationIdRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const host = scrollRef.current;
    if (!pendingDestination || !pdf || pageCount === 0 || !host) return;
    if (appliedDestinationIdRef.current === pendingDestination.id) return;
    appliedDestinationIdRef.current = pendingDestination.id;
    const clamped = Math.max(1, Math.min(pageCount, pendingDestination.page));
    host.scrollTop = pdfPageScrollTop(offsets, clamped - 1);
    onDestinationAppliedRef.current?.(pendingDestination.id);
  }, [pdf, pageCount, offsets, pendingDestination]);

  const onPageChangeRef = useRef(onPageChange);
  useLayoutEffect(() => {
    onPageChangeRef.current = onPageChange;
  });

  useEffect(() => {
    onPageChangeRef.current?.(activePageNumber);
  }, [activePageNumber]);

  const trimmedQuery = query.trim();
  const matches =
    pdf !== null &&
    trimmedQuery.length > 0 &&
    searchResult?.doc === pdf &&
    searchResult.query === trimmedQuery
      ? searchResult.matches
      : [];
  const clampedMatchIndex =
    matches.length > 0 ? Math.max(0, Math.min(matchIndex, matches.length - 1)) : 0;
  const activeMatch = matches.length > 0 ? (matches[clampedMatchIndex] ?? null) : null;

  useEffect(() => {
    if (!pdf || !trimmedQuery) return;
    let cancelled = false;
    void (async () => {
      const found: Array<{ readonly pageIndex: number; readonly pageOccurrence: number }> = [];
      for (let i = 0; i < pdf.numPages; i += 1) {
        if (cancelled) return;
        const page = await pdf.getPage(i + 1);
        const content = await page.getTextContent();
        const text = pdfPageText(
          content.items as ReadonlyArray<{ str: string; hasEOL: boolean } | { type: string }>,
        );
        const count = countPdfFindOccurrences(text, trimmedQuery);
        for (let occurrence = 0; occurrence < count; occurrence += 1) {
          found.push({ pageIndex: i, pageOccurrence: occurrence });
        }
      }
      if (!cancelled) {
        setSearchResult({ doc: pdf, query: trimmedQuery, matches: found });
        setMatchIndex(0);
        if (found[0] !== undefined && scrollRef.current) {
          scrollRef.current.scrollTo({
            top: pdfPageScrollTop(offsetsRef.current, found[0].pageIndex),
            behavior: "smooth",
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdf, trimmedQuery]);

  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(timer);
  }, [flash]);

  useEffect(() => {
    if (findOpen) {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }
  }, [findOpen]);

  const goToPage = (pageNumber: number) => {
    if (!scrollRef.current || pageCount === 0) return;
    const clamped = Math.max(1, Math.min(pageCount, pageNumber));
    scrollRef.current.scrollTo({
      top: pdfPageScrollTop(offsets, clamped - 1),
      behavior: "smooth",
    });
  };

  useImperativeHandle(ref, () => ({
    goToPage,
    flashLocation(pageIndex: number, rect?: ManuscriptRect) {
      goToPage(pageIndex + 1);
      if (rect) {
        setFlash({ page: pageIndex, rect });
      }
    },
    openFind() {
      onFindOpenChange(true);
    },
    focusFind() {
      findInputRef.current?.focus({ preventScroll: true });
      findInputRef.current?.select();
    },
    fitWidth() {
      setZoomMode("page-width");
    },
  }));

  const scrollMatchElementIntoView = (element: HTMLElement) => {
    const host = scrollRef.current;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    const elRect = element.getBoundingClientRect();
    if (elRect.height === 0 && elRect.width === 0) return;
    const visibleTop = hostRect.top + 56;
    const visibleBottom = hostRect.bottom - 56;
    if (elRect.top >= visibleTop && elRect.bottom <= visibleBottom) return;
    host.scrollTo({
      top: Math.max(0, host.scrollTop + elRect.top - hostRect.top - host.clientHeight / 3),
      behavior: "smooth",
    });
  };

  const stepMatch = (direction: 1 | -1) => {
    if (matches.length === 0) return;
    const nextIdx = (clampedMatchIndex + direction + matches.length) % matches.length;
    setMatchIndex(nextIdx);
    const target = matches[nextIdx];
    if (target !== undefined) {
      const pageEl = scrollRef.current?.querySelector(`[data-pdf-page="${target.pageIndex + 1}"]`);
      if (!pageEl) {
        goToPage(target.pageIndex + 1);
      }
    }
  };

  const handlePageRatio = (index: number, ratio: number) => {
    if (!pdfBytes) return;
    setRatioOverrides((prev) => {
      const base = prev?.source === pdfBytes ? prev.ratios : (activeLoaded?.ratios ?? []);
      if (base[index] === ratio) return prev;
      const next = [...base];
      next[index] = ratio;
      return { source: pdfBytes, ratios: next };
    });
  };

  const handleCreateDraft = (draft: DraftAnnotationPayload) => {
    if (tool === "magic" && lockedStamp !== null) {
      const stamp = PRESET_STAMPS[lockedStamp];
      if (stamp) {
        void onCreateAnnotation({
          ...draft,
          comment: resolveMessage(stamp.instruction),
          stamp: stamp.id,
          ...(group !== null ? { group } : {}),
        });
        return;
      }
    }
    if (draft.kind === "delete") {
      void onCreateAnnotation({
        ...draft,
        comment: gt`Delete this passage.`,
        ...(group !== null ? { group } : {}),
      });
      return;
    }
    setEditState(null);
    setDraftState({
      scopeClient,
      scopeProjectId,
      draft,
      comment: "",
    });
  };

  const selectedAnnotation =
    activeEditState !== null
      ? (annotations.find((item) => item.id === activeEditState.annotationId) ?? null)
      : null;

  const numberedByPage = new Map<
    number,
    Array<{ readonly annotation: ManuscriptAnnotation; readonly number: number }>
  >();
  annotations.forEach((annotation, idx) => {
    const bucket = numberedByPage.get(annotation.page) ?? [];
    bucket.push({ annotation, number: idx + 1 });
    numberedByPage.set(annotation.page, bucket);
  });

  const handlePanDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (
      scrollRef.current &&
      target &&
      !target.closest('button, input, textarea, select, a, [role="dialog"], [contenteditable]')
    ) {
      scrollRef.current.focus({ preventScroll: true });
    }
    if (effectiveTool !== "hand" || event.button !== 0 || !scrollRef.current) return;
    if (target?.closest("button, input, textarea, [role='dialog']")) return;
    event.preventDefault();
    panStateRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: scrollRef.current.scrollLeft,
      top: scrollRef.current.scrollTop,
    };
    setPanning(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events may not support capture.
    }
  };

  const handlePanMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panStateRef.current;
    if (!pan || pan.pointerId !== event.pointerId || !scrollRef.current) return;
    scrollRef.current.scrollTo({
      left: pan.left + pan.x - event.clientX,
      top: pan.top + pan.y - event.clientY,
      behavior: "instant",
    });
  };

  const handlePanUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panStateRef.current?.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    panStateRef.current = null;
    setPanning(false);
  };

  const zoomLabel = (value: string): string => {
    if (value === "page-width") return gt`Fit width`;
    if (value === "page-fit") return gt`Fit page`;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? `${Math.round(numeric * 100)}%` : value;
  };

  const activeFlash = flash ?? flashTarget ?? null;

  return (
    <div
      data-manuscript-pdf-body
      data-pdf-tool-active={effectiveTool}
      className="papilot-pdf-body relative flex min-h-0 flex-1 overflow-hidden bg-muted/50 dark:bg-zinc-950/75"
    >
      {rail}

      <div
        ref={scrollRef}
        data-pdf-scroll-host
        tabIndex={0}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        onPointerDown={handlePanDown}
        onPointerMove={handlePanMove}
        onPointerUp={handlePanUp}
        onPointerCancel={handlePanUp}
        className={cn(
          "scrollbar-gutter-both relative min-h-0 min-w-0 flex-1 overflow-auto outline-none",
          effectiveTool === "hand" && (panning ? "cursor-grabbing" : "cursor-grab"),
        )}
      >
        {buildState.status === "building" && buildState.progress ? (
          <div
            role="status"
            data-build-progress-overlay
            className="sticky top-3 z-20 mx-auto flex w-fit items-center gap-2 rounded-full border border-border bg-card/95 px-3 py-1.5 text-xs shadow-sm backdrop-blur-xs"
          >
            <Loader2Icon className="size-3.5 animate-spin text-primary" />
            <span className="font-medium text-foreground">{buildState.progress.phase}</span>
            {buildState.progress.detail ? (
              <span className="font-mono text-muted-foreground">{buildState.progress.detail}</span>
            ) : null}
          </div>
        ) : null}

        {buildState.status === "failed" ? (
          <div
            role="alert"
            data-build-error-overlay
            className="sticky top-3 z-20 mx-auto flex max-w-lg items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive shadow-xs backdrop-blur-xs"
          >
            <AlertCircleIcon className="size-4 shrink-0" />
            <span className="flex-1">
              {buildState.error ??
                gt`The latest changes did not compile. Showing the last valid PDF.`}
            </span>
            <Button type="button" variant="ghost" size="xs" onClick={onOpenProblems}>
              <T>Show problems</T>
            </Button>
          </div>
        ) : null}

        {findOpen ? (
          <div
            data-pdf-find-bar
            className="sticky top-3 right-3 z-20 ml-auto mr-3 flex w-fit items-center gap-1 rounded-lg border border-border bg-card/95 p-1.5 shadow-md backdrop-blur-xs"
          >
            <InputGroup className="w-48">
              <InputGroupAddon align="inline-start">
                <SearchIcon className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                ref={findInputRef}
                aria-label={gt`Search the PDF`}
                placeholder={gt`Find in PDF`}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setMatchIndex(0);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    stepMatch(event.shiftKey ? -1 : 1);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    onFindOpenChange(false);
                  }
                }}
              />
            </InputGroup>
            <span
              aria-live="polite"
              data-pdf-find-count
              className="min-w-14 px-1 text-center text-xs tabular-nums text-muted-foreground"
            >
              {query.trim()
                ? matches.length > 0
                  ? gt`${{ current: String(clampedMatchIndex + 1) }} of ${{ total: String(matches.length) }}`
                  : gt`No matches`
                : ""}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Previous match`}
              disabled={matches.length === 0}
              onClick={() => stepMatch(-1)}
            >
              <ChevronUpIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Next match`}
              disabled={matches.length === 0}
              onClick={() => stepMatch(1)}
            >
              <ChevronDownIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Close search`}
              onClick={() => onFindOpenChange(false)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        ) : null}

        {loading && !pdf ? (
          <div className="flex h-full min-h-64 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2Icon className="size-5 animate-spin text-primary" />
            <p role="status">
              <T>Opening the PDF…</T>
            </p>
          </div>
        ) : loadError || renderError ? (
          <div
            role="alert"
            className="mx-auto my-12 flex max-w-md flex-col items-center gap-2 rounded-lg border border-destructive/30 bg-card p-6 text-center text-sm"
          >
            <AlertCircleIcon className="size-5 text-destructive" />
            <p className="font-medium text-foreground">
              <T>Could not render the manuscript PDF</T>
            </p>
            <p className="text-xs text-muted-foreground">{loadError ?? renderError}</p>
          </div>
        ) : pdf ? (
          <div
            className="relative mx-auto"
            style={{ width: `${width}px`, height: `${totalHeight}px` }}
          >
            {visible.map(({ index, ratio }) => (
              <div
                key={index}
                style={{
                  position: "absolute",
                  left: 0,
                  top: `${offsets[index] ?? 0}px`,
                  width: `${width}px`,
                  height: `${width * ratio}px`,
                }}
              >
                <ManuscriptPdfPage
                  document={pdf}
                  index={index}
                  width={width}
                  query={findOpen ? query : ""}
                  activeMatchOccurrence={
                    findOpen && activeMatch?.pageIndex === index ? activeMatch.pageOccurrence : null
                  }
                  onRevealMatchElement={scrollMatchElementIntoView}
                  tool={effectiveTool}
                  scopeClient={scopeClient}
                  scopeProjectId={scopeProjectId}
                  annotations={numberedByPage.get(index) ?? []}
                  activeAnnotationId={activeEditState?.annotationId ?? null}
                  flashRect={activeFlash && activeFlash.page === index ? activeFlash.rect : null}
                  onSize={handlePageRatio}
                  onSelectAnnotation={(annotation) => {
                    setDraftState(null);
                    setEditState({
                      scopeClient,
                      scopeProjectId,
                      annotationId: annotation.id,
                      comment: annotation.comment,
                    });
                  }}
                  onCreateDraft={handleCreateDraft}
                />
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {pageCount > 0 ? (
        <div
          data-pdf-page-controls
          className="pointer-events-auto absolute right-3 bottom-3 z-20 hidden items-center gap-1 rounded-lg border border-border/80 bg-card/95 px-1.5 py-0.5 shadow-sm backdrop-blur-xs sm:flex"
        >
          <div className="flex items-center gap-0.5">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`Previous page`}
                  disabled={activePageNumber <= 1}
                  onClick={() => goToPage(activePageNumber - 1)}
                >
                  <ChevronUpIcon className="size-3.5" />
                </Button>
              }
              label={gt`Previous page`}
              side="top"
            />
            <input
              aria-label={gt`Page number`}
              inputMode="numeric"
              value={pageInput}
              onChange={(event) => setEditingPageInput(event.target.value.replace(/\D/g, ""))}
              onFocus={(event) => {
                setEditingPageInput(String(activePageNumber));
                event.currentTarget.select();
              }}
              onBlur={() => setEditingPageInput(null)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                const parsed = Number.parseInt(pageInput, 10);
                if (Number.isFinite(parsed)) goToPage(parsed);
                setEditingPageInput(null);
                event.currentTarget.blur();
              }}
              className="h-6 w-8 rounded-sm border border-transparent bg-transparent text-center text-xs tabular-nums text-foreground outline-none hover:border-border focus:border-ring"
            />
            <span className="pr-1 text-xs tabular-nums text-muted-foreground">/ {pageCount}</span>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`Next page`}
                  disabled={activePageNumber >= pageCount}
                  onClick={() => goToPage(activePageNumber + 1)}
                >
                  <ChevronDownIcon className="size-3.5" />
                </Button>
              }
              label={gt`Next page`}
              side="top"
            />
          </div>

          <span aria-hidden="true" className="h-4 w-px bg-border" />

          <div className="flex items-center gap-0.5">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`Zoom out`}
                  onClick={() => setZoomMode(String(stepPdfZoom(scale, -1)))}
                >
                  <MinusIcon className="size-3.5" />
                </Button>
              }
              label={gt`Zoom out`}
              side="top"
            />
            <Select
              value={
                ZOOM_PRESETS.includes(zoomMode as (typeof ZOOM_PRESETS)[number])
                  ? zoomMode
                  : String(Math.round(scale * 100) / 100)
              }
              onValueChange={(next) => {
                if (next) setZoomMode(next);
              }}
            >
              <SelectTrigger aria-label={gt`Zoom`} size="sm">
                <SelectValue>{zoomLabel(zoomMode)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="center" side="top">
                {ZOOM_PRESETS.map((preset) => (
                  <SelectItem key={preset} value={preset}>
                    {zoomLabel(preset)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`Zoom in`}
                  onClick={() => setZoomMode(String(stepPdfZoom(scale, 1)))}
                >
                  <PlusIcon className="size-3.5" />
                </Button>
              }
              label={gt`Zoom in`}
              side="top"
            />
          </div>
        </div>
      ) : null}

      {activeDraftState ? (
        <div
          role="dialog"
          aria-label={gt`New annotation`}
          className="absolute right-4 bottom-16 z-30 flex w-80 flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-lg"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">
              {gt`New note · Page ${{ page: String(activeDraftState.draft.page + 1) }}`}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Cancel`}
              onClick={() => setDraftState(null)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
          {activeDraftState.draft.quote ? (
            <blockquote className="line-clamp-2 border-l-2 border-primary/60 pl-2 text-xs text-muted-foreground">
              {activeDraftState.draft.quote}
            </blockquote>
          ) : null}
          <Textarea
            autoFocus
            aria-label={gt`Note instruction`}
            placeholder={gt`Write a note for your agent…`}
            value={activeDraftState.comment}
            onChange={(event) => {
              const nextComment = event.target.value;
              setDraftState((current) =>
                current === activeDraftState ? { ...current, comment: nextComment } : current,
              );
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                const submitted = activeDraftState;
                void onCreateAnnotation({
                  ...submitted.draft,
                  comment: submitted.comment.trim() || gt`Review this passage.`,
                  ...(group !== null ? { group } : {}),
                }).then(() => {
                  setDraftState((current) => (current === submitted ? null : current));
                });
              }
            }}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button type="button" variant="ghost" size="xs" onClick={() => setDraftState(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              variant="default"
              size="xs"
              onClick={() => {
                const submitted = activeDraftState;
                void onCreateAnnotation({
                  ...submitted.draft,
                  comment: submitted.comment.trim() || gt`Review this passage.`,
                  ...(group !== null ? { group } : {}),
                }).then(() => {
                  setDraftState((current) => (current === submitted ? null : current));
                });
              }}
            >
              <T>Add note</T>
            </Button>
          </div>
        </div>
      ) : null}

      {selectedAnnotation && activeEditState ? (
        <div
          role="dialog"
          aria-label={gt`Edit annotation`}
          className="absolute right-4 bottom-16 z-30 flex w-80 flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-lg"
        >
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 rounded-full",
                  COLOR_GROUPS.find((c) => c.id === selectedAnnotation.group)?.swatchClass ??
                    "bg-amber-400",
                )}
              />
              {gt`Note · Page ${{ page: String(selectedAnnotation.page + 1) }}`}
            </span>
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost-destructive"
                size="icon-xs"
                aria-label={gt`Delete note`}
                onClick={() => {
                  const target = selectedAnnotation;
                  setEditState(null);
                  void onDeleteAnnotation(target);
                }}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Close`}
                onClick={() => setEditState(null)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          </div>
          {selectedAnnotation.quote ? (
            <blockquote className="line-clamp-2 border-l-2 border-primary/60 pl-2 text-xs text-muted-foreground">
              {selectedAnnotation.quote}
            </blockquote>
          ) : null}
          <Textarea
            aria-label={gt`Edit note instruction`}
            value={activeEditState.comment}
            onChange={(event) => {
              const nextComment = event.target.value;
              setEditState((current) =>
                current === activeEditState ? { ...current, comment: nextComment } : current,
              );
            }}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="default"
              size="xs"
              onClick={() => {
                const submitted = activeEditState;
                const id = selectedAnnotation.id;
                void onUpdateAnnotation(id, submitted.comment.trim()).then(() => {
                  setEditState((current) => (current === submitted ? null : current));
                });
              }}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
