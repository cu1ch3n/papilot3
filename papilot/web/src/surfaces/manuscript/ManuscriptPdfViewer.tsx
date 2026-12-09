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
  pdfPageWidth,
  pdfResizedScrollTop,
  stepPdfZoom,
  visiblePdfPages,
} from "~/components/files/pdfLayout";
import "../../styles.css";
import "~/components/files/pdfViewer.css";
import {
  countPdfFindOccurrencesInRuns,
  findPdfPageMatchSlices,
  type PdfFindRunSlice,
} from "./pdfFindLogic";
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
  BuildProgress,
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

function findRectToStyle(rect: ManuscriptRect): CSSProperties {
  return {
    left: `${rect[0] * 100}%`,
    top: `${rect[1] * 100}%`,
    width: `max(2px, ${(rect[2] - rect[0]) * 100}%)`,
    height: `max(2px, ${(rect[3] - rect[1]) * 100}%)`,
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

const FIND_MATCH_FILL = "rgba(250, 204, 21, 0.42)";
const FIND_MEASURE_BUDGET_MS = 6;
const FIND_VIEWPORT_OVERSCAN_PX = 240;
const MAX_FIND_CANVAS_DIM = 2048;

interface ActiveFindBox {
  readonly id: string;
  readonly rect: ManuscriptRect;
}

interface PageFindIndex {
  readonly query: string;
  readonly elements: ReadonlyArray<Element>;
  readonly occurrences: ReadonlyArray<ReadonlyArray<PdfFindRunSlice>>;
}

function pdfTextContentRuns(
  items: ReadonlyArray<{ str: string; hasEOL: boolean } | { type: string }>,
): ReadonlyArray<string> {
  const runs: string[] = [];
  for (const item of items) {
    if (!("str" in item)) continue;
    runs.push(item.str);
    if (item.hasEOL) {
      runs.push("\n");
    }
  }
  return runs;
}

function formatBuildProgressPhase(progress: BuildProgress, gt: ReturnType<typeof useGT>): string {
  switch (progress.phaseCode) {
    case "running-latex":
      if (progress.engine && progress.pass !== undefined && progress.totalPasses !== undefined) {
        return gt`Running ${{ engine: progress.engine }} (pass ${{ pass: String(progress.pass) }} of ${{ total: String(progress.totalPasses) }})`;
      }
      if (progress.engine) {
        return gt`Running ${{ engine: progress.engine }}`;
      }
      return gt`Running LaTeX`;
    case "bibliography":
      return gt`Updating bibliography`;
    case "finalizing":
      return gt`Finalizing PDF`;
    case "compiling":
      return gt`Compiling manuscript`;
    default:
      return progress.phase;
  }
}

function measureSlicesOnPage(
  elements: ReadonlyArray<Element>,
  slices: ReadonlyArray<PdfFindRunSlice>,
  pageBox: DOMRect,
): ReadonlyArray<ManuscriptRect> {
  if (pageBox.width <= 0 || pageBox.height <= 0) return [];
  const rects: ManuscriptRect[] = [];
  for (const slice of slices) {
    const element = elements[slice.run];
    if (!element || element.tagName === "BR") continue;
    const range = createElementTextRange(element, slice.start, slice.end);
    if (!range) continue;
    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0.5 && r.height > 0.5,
    );
    for (const rect of clientRects) {
      rects.push([
        clampUnit((rect.left - pageBox.left) / pageBox.width),
        clampUnit((rect.top - pageBox.top) / pageBox.height),
        clampUnit((rect.right - pageBox.left) / pageBox.width),
        clampUnit((rect.bottom - pageBox.top) / pageBox.height),
      ]);
    }
  }
  return rects;
}

function releaseFindCanvas(canvas: HTMLCanvasElement): void {
  if (canvas.width !== 0) canvas.width = 0;
  if (canvas.height !== 0) canvas.height = 0;
  canvas.dataset.pdfFindHits = "0";
}

function computeFindCanvasDimensions(
  pageWidth: number,
  pageHeight: number,
): { readonly pixelWidth: number; readonly pixelHeight: number } {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rawW = Math.max(1, Math.round(pageWidth * dpr));
  const rawH = Math.max(1, Math.round(pageHeight * dpr));
  const downscale = Math.min(1, MAX_FIND_CANVAS_DIM / Math.max(rawW, rawH));
  return {
    pixelWidth: Math.max(1, Math.round(rawW * downscale)),
    pixelHeight: Math.max(1, Math.round(rawH * downscale)),
  };
}

function drawFindRects(
  ctx: CanvasRenderingContext2D,
  pixelWidth: number,
  pixelHeight: number,
  rects: ReadonlyArray<ManuscriptRect>,
): void {
  ctx.fillStyle = FIND_MATCH_FILL;
  for (const [x0, y0, x1, y1] of rects) {
    const rx = x0 * pixelWidth;
    const ry = y0 * pixelHeight;
    const rw = (x1 - x0) * pixelWidth;
    const rh = (y1 - y0) * pixelHeight;
    if (rw <= 0 || rh <= 0) continue;
    ctx.fillRect(rx, ry, rw, rh);
  }
}

function repaintFindCanvas(
  canvas: HTMLCanvasElement,
  pageWidth: number,
  pageHeight: number,
  measured: ReadonlyMap<number, ReadonlyArray<ManuscriptRect>>,
  totalHits: number,
): void {
  if (totalHits === 0 || pageWidth <= 0 || pageHeight <= 0) {
    releaseFindCanvas(canvas);
    return;
  }
  const { pixelWidth, pixelHeight } = computeFindCanvasDimensions(pageWidth, pageHeight);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, pixelWidth, pixelHeight);
  for (const rects of measured.values()) {
    drawFindRects(ctx, pixelWidth, pixelHeight, rects);
  }
  canvas.dataset.pdfFindHits = String(totalHits);
}

function appendFindCanvasRects(
  canvas: HTMLCanvasElement,
  pageWidth: number,
  pageHeight: number,
  newRects: ReadonlyArray<ManuscriptRect>,
  allMeasured: ReadonlyMap<number, ReadonlyArray<ManuscriptRect>>,
  totalHits: number,
): void {
  if (totalHits === 0 || pageWidth <= 0 || pageHeight <= 0) {
    releaseFindCanvas(canvas);
    return;
  }
  const { pixelWidth, pixelHeight } = computeFindCanvasDimensions(pageWidth, pageHeight);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    repaintFindCanvas(canvas, pageWidth, pageHeight, allMeasured, totalHits);
    return;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  drawFindRects(ctx, pixelWidth, pixelHeight, newRects);
  canvas.dataset.pdfFindHits = String(totalHits);
}

function ManuscriptPdfPage(props: {
  readonly document: PDFDocumentProxy;
  readonly index: number;
  readonly width: number;
  readonly query: string;
  readonly activeMatchOccurrence: number | null;
  readonly onRevealMatchElement?: ((element: HTMLElement) => void) | undefined;
  readonly regionDraft: ManuscriptRect | null;
  readonly tool: PdfTool;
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
  const findOverlayRef = useRef<HTMLDivElement>(null);
  const findCanvasRef = useRef<HTMLCanvasElement>(null);
  const findIndexRef = useRef<PageFindIndex | null>(null);
  const measuredHitsRef = useRef(new Map<number, ReadonlyArray<ManuscriptRect>>());
  const [activeHitState, setActiveHitState] = useState<{
    readonly query: string;
    readonly occurrence: number;
    readonly boxes: ReadonlyArray<ActiveFindBox>;
  } | null>(null);

  const {
    document: pdf,
    index,
    width,
    query,
    activeMatchOccurrence,
    onRevealMatchElement,
    onSize,
    regionDraft,
  } = props;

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

  const onRevealMatchElementRef = useRef(onRevealMatchElement);
  const activeMatchOccurrenceRef = useRef(activeMatchOccurrence);
  useLayoutEffect(() => {
    onRevealMatchElementRef.current = onRevealMatchElement;
    activeMatchOccurrenceRef.current = activeMatchOccurrence;
  });

  useEffect(() => {
    const node = textRef.current;
    if (!node) return;
    const trimmed = query.trim();
    if (!trimmed) {
      findIndexRef.current = null;
      measuredHitsRef.current.clear();
      const canvas = findCanvasRef.current;
      if (canvas) {
        releaseFindCanvas(canvas);
      }
      return;
    }

    let cancelled = false;
    let rebuildRafId: number | null = null;
    let scrollRafId: number | null = null;
    let sliceRafId: number | null = null;
    let dprRafId: number | null = null;
    let dprMql: MediaQueryList | null = null;

    const cancelSlice = () => {
      if (sliceRafId !== null) {
        cancelAnimationFrame(sliceRafId);
        sliceRafId = null;
      }
    };

    const syncActiveHit = (indexState: PageFindIndex, pageBox: DOMRect) => {
      const activeOcc = activeMatchOccurrenceRef.current;
      if (activeOcc === null || activeOcc < 0 || activeOcc >= indexState.occurrences.length) {
        setActiveHitState(null);
        return;
      }
      let rects = measuredHitsRef.current.get(activeOcc);
      if (!rects) {
        rects = measureSlicesOnPage(
          indexState.elements,
          indexState.occurrences[activeOcc]!,
          pageBox,
        );
        measuredHitsRef.current.set(activeOcc, rects);
        const canvas = findCanvasRef.current;
        if (canvas && rects.length > 0) {
          appendFindCanvasRects(
            canvas,
            pageBox.width,
            pageBox.height,
            rects,
            measuredHitsRef.current,
            indexState.occurrences.length,
          );
        }
      }
      setActiveHitState({
        query: trimmed,
        occurrence: activeOcc,
        boxes: rects.map((rect, part) => ({
          id: `${trimmed}:${activeOcc}:${part}:${rect[0].toFixed(4)}:${rect[1].toFixed(4)}`,
          rect,
        })),
      });
    };

    const computeVisibleRuns = (indexState: PageFindIndex): ReadonlySet<number> => {
      const scrollHost = pageBoxRef.current?.closest("[data-pdf-scroll-host]");
      const viewRect = scrollHost?.getBoundingClientRect();
      const referencedRuns = new Set<number>();
      for (let i = 0; i < indexState.occurrences.length; i += 1) {
        if (measuredHitsRef.current.has(i)) continue;
        for (const slice of indexState.occurrences[i]!) {
          referencedRuns.add(slice.run);
        }
      }
      if (!viewRect || viewRect.width <= 0 || viewRect.height <= 0) {
        return referencedRuns;
      }
      const top = viewRect.top - FIND_VIEWPORT_OVERSCAN_PX;
      const bottom = viewRect.bottom + FIND_VIEWPORT_OVERSCAN_PX;
      const left = viewRect.left - FIND_VIEWPORT_OVERSCAN_PX;
      const right = viewRect.right + FIND_VIEWPORT_OVERSCAN_PX;
      const visibleRuns = new Set<number>();
      for (const run of referencedRuns) {
        const element = indexState.elements[run];
        if (!element || element.tagName === "BR") continue;
        const rect = element.getBoundingClientRect();
        if (rect.bottom >= top && rect.top <= bottom && rect.right >= left && rect.left <= right) {
          visibleRuns.add(run);
        }
      }
      return visibleRuns;
    };

    const measureVisibleSlice = (
      indexState: PageFindIndex,
      startIdx: number,
      visibleRuns: ReadonlySet<number>,
    ) => {
      if (cancelled || findIndexRef.current !== indexState) return;
      const pageEl = pageBoxRef.current;
      if (!pageEl) return;
      // Read the page's current viewport rect in the same frame as range.getClientRects()
      // so scrolling between slices never shifts newly measured highlights.
      const pageBox = pageEl.getBoundingClientRect();
      if (pageBox.width <= 0 || pageBox.height <= 0) return;

      const batchRects: ManuscriptRect[] = [];
      const frameStart = performance.now();
      for (let i = startIdx; i < indexState.occurrences.length; i += 1) {
        if (measuredHitsRef.current.has(i)) continue;
        const slices = indexState.occurrences[i]!;
        let inViewport = i === activeMatchOccurrenceRef.current;
        if (!inViewport) {
          for (const slice of slices) {
            if (visibleRuns.has(slice.run)) {
              inViewport = true;
              break;
            }
          }
        }
        if (!inViewport) continue;
        const rects = measureSlicesOnPage(indexState.elements, slices, pageBox);
        measuredHitsRef.current.set(i, rects);
        for (const rect of rects) {
          batchRects.push(rect);
        }
        if (performance.now() - frameStart >= FIND_MEASURE_BUDGET_MS) {
          const canvas = findCanvasRef.current;
          if (canvas && batchRects.length > 0) {
            appendFindCanvasRects(
              canvas,
              pageBox.width,
              pageBox.height,
              batchRects,
              measuredHitsRef.current,
              indexState.occurrences.length,
            );
          }
          sliceRafId = requestAnimationFrame(() => {
            sliceRafId = null;
            measureVisibleSlice(indexState, i + 1, visibleRuns);
          });
          return;
        }
      }
      const canvas = findCanvasRef.current;
      if (canvas) {
        if (batchRects.length > 0) {
          appendFindCanvasRects(
            canvas,
            pageBox.width,
            pageBox.height,
            batchRects,
            measuredHitsRef.current,
            indexState.occurrences.length,
          );
        } else if (indexState.occurrences.length > 0) {
          canvas.dataset.pdfFindHits = String(indexState.occurrences.length);
        }
      }
    };

    const rebuildIndexAndMeasure = () => {
      rebuildRafId = null;
      if (cancelled) return;
      cancelSlice();
      const pageEl = pageBoxRef.current;
      if (!pageEl) return;
      const pageBox = pageEl.getBoundingClientRect();
      if (pageBox.width <= 0 || pageBox.height <= 0) return;
      const elements = Array.from(node.querySelectorAll('span[role="presentation"], br'));
      const occurrences = findPdfPageMatchSlices(
        elements.map((element) => (element.tagName === "BR" ? "\n" : (element.textContent ?? ""))),
        trimmed,
      );
      measuredHitsRef.current.clear();
      const indexState: PageFindIndex = { query: trimmed, elements, occurrences };
      findIndexRef.current = indexState;
      const canvas = findCanvasRef.current;
      if (occurrences.length === 0) {
        setActiveHitState(null);
        if (canvas) {
          releaseFindCanvas(canvas);
        }
        return;
      }
      if (canvas) {
        repaintFindCanvas(
          canvas,
          pageBox.width,
          pageBox.height,
          measuredHitsRef.current,
          occurrences.length,
        );
      }
      syncActiveHit(indexState, pageBox);
      const visibleRuns = computeVisibleRuns(indexState);
      measureVisibleSlice(indexState, 0, visibleRuns);
    };

    const scheduleRebuild = () => {
      if (cancelled || rebuildRafId !== null) return;
      rebuildRafId = requestAnimationFrame(rebuildIndexAndMeasure);
    };

    const scheduleScrollMeasure = () => {
      if (cancelled || scrollRafId !== null || rebuildRafId !== null) return;
      scrollRafId = requestAnimationFrame(() => {
        scrollRafId = null;
        if (cancelled) return;
        const indexState = findIndexRef.current;
        if (!indexState || indexState.occurrences.length === 0) return;
        const visibleRuns = computeVisibleRuns(indexState);
        if (visibleRuns.size === 0) return;
        cancelSlice();
        measureVisibleSlice(indexState, 0, visibleRuns);
      });
    };

    const handleDprChange = () => {
      subscribeDpr();
      if (cancelled || dprRafId !== null) return;
      dprRafId = requestAnimationFrame(() => {
        dprRafId = null;
        if (cancelled) return;
        const indexState = findIndexRef.current;
        const pageEl = pageBoxRef.current;
        const canvas = findCanvasRef.current;
        if (!indexState || !pageEl || !canvas) return;
        const pageBox = pageEl.getBoundingClientRect();
        repaintFindCanvas(
          canvas,
          pageBox.width,
          pageBox.height,
          measuredHitsRef.current,
          indexState.occurrences.length,
        );
      });
    };

    const subscribeDpr = () => {
      dprMql?.removeEventListener("change", handleDprChange);
      dprMql = null;
      if (typeof window.matchMedia !== "function") return;
      const currentDpr = window.devicePixelRatio || 1;
      dprMql = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      dprMql.addEventListener("change", handleDprChange);
    };

    scheduleRebuild();
    subscribeDpr();
    const mutationObserver = new MutationObserver(scheduleRebuild);
    mutationObserver.observe(node, { childList: true, subtree: true });
    const pageEl = pageBoxRef.current;
    let lastPageWidth = pageEl?.clientWidth ?? 0;
    let lastPageHeight = pageEl?.clientHeight ?? 0;
    const resizeObserver = pageEl
      ? new ResizeObserver(() => {
          const nextWidth = pageEl.clientWidth;
          const nextHeight = pageEl.clientHeight;
          if (nextWidth === lastPageWidth && nextHeight === lastPageHeight) return;
          lastPageWidth = nextWidth;
          lastPageHeight = nextHeight;
          scheduleRebuild();
        })
      : null;
    if (pageEl && resizeObserver) {
      resizeObserver.observe(pageEl);
    }
    const scrollHost = pageEl?.closest("[data-pdf-scroll-host]");
    scrollHost?.addEventListener("scroll", scheduleScrollMeasure, { passive: true });
    return () => {
      cancelled = true;
      if (rebuildRafId !== null) cancelAnimationFrame(rebuildRafId);
      if (scrollRafId !== null) cancelAnimationFrame(scrollRafId);
      if (dprRafId !== null) cancelAnimationFrame(dprRafId);
      cancelSlice();
      dprMql?.removeEventListener("change", handleDprChange);
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      scrollHost?.removeEventListener("scroll", scheduleScrollMeasure);
      const canvas = findCanvasRef.current;
      if (canvas) {
        releaseFindCanvas(canvas);
      }
    };
  }, [query]);

  useEffect(() => {
    const trimmed = query.trim();
    const indexState = findIndexRef.current;
    if (!trimmed || !indexState || indexState.query !== trimmed) {
      return;
    }
    if (
      activeMatchOccurrence === null ||
      activeMatchOccurrence < 0 ||
      activeMatchOccurrence >= indexState.occurrences.length
    ) {
      setActiveHitState(null);
      return;
    }
    let rects = measuredHitsRef.current.get(activeMatchOccurrence);
    if (!rects) {
      const pageEl = pageBoxRef.current;
      if (!pageEl) return;
      const pageBox = pageEl.getBoundingClientRect();
      rects = measureSlicesOnPage(
        indexState.elements,
        indexState.occurrences[activeMatchOccurrence]!,
        pageBox,
      );
      measuredHitsRef.current.set(activeMatchOccurrence, rects);
      const canvas = findCanvasRef.current;
      if (canvas && rects.length > 0) {
        appendFindCanvasRects(
          canvas,
          pageBox.width,
          pageBox.height,
          rects,
          measuredHitsRef.current,
          indexState.occurrences.length,
        );
      }
    }
    setActiveHitState({
      query: trimmed,
      occurrence: activeMatchOccurrence,
      boxes: rects.map((rect, part) => ({
        id: `${trimmed}:${activeMatchOccurrence}:${part}:${rect[0].toFixed(4)}:${rect[1].toFixed(4)}`,
        rect,
      })),
    });
  }, [activeMatchOccurrence, query]);

  const trimmedPageQuery = query.trim();
  const visibleActiveHitBoxes =
    trimmedPageQuery &&
    activeMatchOccurrence !== null &&
    activeHitState?.query === trimmedPageQuery &&
    activeHitState.occurrence === activeMatchOccurrence
      ? activeHitState.boxes
      : [];

  useEffect(() => {
    if (
      activeMatchOccurrence === null ||
      !activeHitState ||
      activeHitState.query !== trimmedPageQuery ||
      activeHitState.occurrence !== activeMatchOccurrence ||
      activeHitState.boxes.length === 0
    ) {
      return;
    }
    const overlay = findOverlayRef.current;
    if (!overlay) return;
    const activeEl = overlay.querySelector<HTMLElement>('[data-pdf-find-current="true"]');
    if (activeEl) {
      onRevealMatchElementRef.current?.(activeEl);
    }
  }, [activeMatchOccurrence, activeHitState, trimmedPageQuery]);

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
    if ((event.pointerType === "mouse" && event.button !== 0) || !pageBoxRef.current) return;
    if (props.tool !== "point") return;
    const box = pageBoxRef.current.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const x = clampUnit((event.clientX - box.left) / box.width);
    const y = clampUnit((event.clientY - box.top) / box.height);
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
          "absolute inset-0 overflow-clip [&_span]:absolute [&_br]:absolute [&_span]:whitespace-pre [&_span]:origin-top-left [&_span]:text-transparent",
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
        <canvas
          ref={findCanvasRef}
          width={0}
          height={0}
          data-pdf-find-canvas
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
        {visibleActiveHitBoxes.map((box) => (
          <div
            key={box.id}
            data-pdf-find-hit={activeMatchOccurrence ?? undefined}
            data-pdf-find-current="true"
            style={findRectToStyle(box.rect)}
            className="absolute z-[1] rounded-[2px] pdf-find-match-current"
          />
        ))}
      </div>

      {props.tool === "region" || props.tool === "point" ? (
        <div
          data-pdf-capture-overlay
          className={cn(
            "absolute inset-0 z-10 cursor-crosshair",
            props.tool === "region" && "touch-none",
          )}
          onPointerDown={props.tool === "point" ? handleOverlayPointerDown : undefined}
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
  const pinchStateRef = useRef<{
    readonly pointerIds: readonly [number, number];
    readonly initialDistance: number;
    readonly initialScale: number;
    lastMidX: number;
    lastMidY: number;
  } | null>(null);
  const [regionDraftState, setRegionDraftState] = useState<{
    readonly scopeClient: unknown;
    readonly scopeProjectId: string | null;
    readonly pageIndex: number;
    readonly rect: ManuscriptRect;
  } | null>(null);
  const activeRegionDraft =
    regionDraftState !== null &&
    regionDraftState.scopeClient === scopeClient &&
    regionDraftState.scopeProjectId === scopeProjectId
      ? regionDraftState
      : null;
  if (regionDraftState !== null && activeRegionDraft === null) {
    setRegionDraftState(null);
  }
  const regionDraftRectRef = useRef<ManuscriptRect | null>(null);
  const activeRegionPointersRef = useRef(
    new Map<number, { x: number; y: number; readonly pointerType: string }>(),
  );
  const regionMultiTouchRef = useRef(false);
  const regionDragRef = useRef<{
    readonly pointerId: number;
    readonly pointerType: string;
    readonly pageIndex: number;
    readonly pageEl: HTMLElement;
    readonly scopeClient: unknown;
    readonly scopeProjectId: string | null;
    readonly x: number;
    readonly y: number;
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
  const latestScaleRef = useRef(scale);
  useLayoutEffect(() => {
    latestScaleRef.current = scale;
  });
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
  const pendingScrollSettleRef = useRef<{
    raf1: number | null;
    raf2: number | null;
    targetPageIndex: number | null;
    lastWrittenTop: number | null;
  }>({ raf1: null, raf2: null, targetPageIndex: null, lastWrittenTop: null });
  useEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelDestinationRetry = () => {
      const pending = pendingScrollSettleRef.current;
      if (pending.raf1 !== null) {
        cancelAnimationFrame(pending.raf1);
        pending.raf1 = null;
      }
      if (pending.raf2 !== null) {
        cancelAnimationFrame(pending.raf2);
        pending.raf2 = null;
      }
      pending.targetPageIndex = null;
      pending.lastWrittenTop = null;
    };
    const syncScroll = () => {
      setScrollTop(host.scrollTop);
    };
    const supportsScrollEnd = "onscrollend" in window;
    const handleScroll = () => {
      const pending = pendingScrollSettleRef.current;
      if (pending.targetPageIndex !== null) {
        const expectedTop = pdfPageScrollTop(offsetsRef.current, pending.targetPageIndex);
        const matchesExpected = Math.abs(host.scrollTop - expectedTop) <= 2;
        const matchesLastWrite =
          pending.lastWrittenTop !== null && Math.abs(host.scrollTop - pending.lastWrittenTop) <= 2;
        if (!matchesExpected && !matchesLastWrite) {
          cancelDestinationRetry();
        }
      }
      syncScroll();
      if (!supportsScrollEnd) {
        if (settleTimer !== null) clearTimeout(settleTimer);
        settleTimer = setTimeout(syncScroll, 150);
      }
    };
    const handleNavKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " "
      ) {
        cancelDestinationRetry();
      }
    };
    host.addEventListener("scroll", handleScroll, { passive: true });
    if (supportsScrollEnd) {
      host.addEventListener("scrollend", syncScroll, { passive: true });
    }
    host.addEventListener("wheel", cancelDestinationRetry, { passive: true });
    host.addEventListener("touchstart", cancelDestinationRetry, { passive: true });
    host.addEventListener("pointerdown", cancelDestinationRetry, { passive: true });
    host.addEventListener("keydown", handleNavKeyDown);
    return () => {
      cancelDestinationRetry();
      if (settleTimer !== null) clearTimeout(settleTimer);
      host.removeEventListener("scroll", handleScroll);
      if (supportsScrollEnd) {
        host.removeEventListener("scrollend", syncScroll);
      }
      host.removeEventListener("wheel", cancelDestinationRetry);
      host.removeEventListener("touchstart", cancelDestinationRetry);
      host.removeEventListener("pointerdown", cancelDestinationRetry);
      host.removeEventListener("keydown", handleNavKeyDown);
    };
  }, []);

  const appliedDestinationIdRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const host = scrollRef.current;
    if (!pendingDestination || !pdf || pageCount === 0 || !host) return;
    if (appliedDestinationIdRef.current === pendingDestination.id) return;
    appliedDestinationIdRef.current = pendingDestination.id;
    const clamped = Math.max(1, Math.min(pageCount, pendingDestination.page));
    const targetPageIndex = clamped - 1;
    const targetTop = pdfPageScrollTop(offsets, targetPageIndex);
    host.scrollTop = targetTop;
    onDestinationAppliedRef.current?.(pendingDestination.id);
    // WebKit can clamp scrollTop before first-paint overflow layout settles or suppress
    // the scroll event on initial layout writes, so settle across two animation frames
    // using the latest page offsets unless the user initiates a scroll first.
    const pending = pendingScrollSettleRef.current;
    if (pending.raf1 !== null) {
      cancelAnimationFrame(pending.raf1);
      pending.raf1 = null;
    }
    if (pending.raf2 !== null) {
      cancelAnimationFrame(pending.raf2);
      pending.raf2 = null;
    }
    pending.targetPageIndex = targetPageIndex;
    pending.lastWrittenTop = host.scrollTop;
    pending.raf1 = requestAnimationFrame(() => {
      pending.raf1 = null;
      if (pending.targetPageIndex !== targetPageIndex) return;
      const freshTargetTop = pdfPageScrollTop(offsetsRef.current, targetPageIndex);
      if (Math.abs(host.scrollTop - freshTargetTop) > 1) {
        host.scrollTop = freshTargetTop;
      }
      pending.lastWrittenTop = host.scrollTop;
      setScrollTop(host.scrollTop);
      pending.raf2 = requestAnimationFrame(() => {
        pending.raf2 = null;
        if (pending.targetPageIndex !== targetPageIndex) return;
        const settledTargetTop = pdfPageScrollTop(offsetsRef.current, targetPageIndex);
        if (Math.abs(host.scrollTop - settledTargetTop) > 1) {
          host.scrollTop = settledTargetTop;
        }
        pending.targetPageIndex = null;
        pending.lastWrittenTop = null;
        setScrollTop(host.scrollTop);
      });
    });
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
        const runs = pdfTextContentRuns(
          content.items as ReadonlyArray<{ str: string; hasEOL: boolean } | { type: string }>,
        );
        const count = countPdfFindOccurrencesInRuns(runs, trimmedQuery);
        for (let occurrence = 0; occurrence < count; occurrence += 1) {
          found.push({ pageIndex: i, pageOccurrence: occurrence });
        }
      }
      if (!cancelled) {
        setSearchResult({ doc: pdf, query: trimmedQuery, matches: found });
        setMatchIndex(0);
        if (found[0] !== undefined && scrollRef.current) {
          const firstPageEl = scrollRef.current.querySelector(
            `[data-pdf-page="${found[0].pageIndex + 1}"]`,
          );
          if (!firstPageEl) {
            scrollRef.current.scrollTo({
              top: pdfPageScrollTop(offsetsRef.current, found[0].pageIndex),
              behavior: "smooth",
            });
          }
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

  const findReturnFocusRef = useRef<HTMLElement | null>(null);
  const prevFindOpenRef = useRef(false);

  const restoreFocusAfterFindClose = () => {
    const returnEl = findReturnFocusRef.current;
    findReturnFocusRef.current = null;
    if (
      returnEl &&
      returnEl.isConnected &&
      returnEl.closest("[hidden],[inert]") === null &&
      returnEl.getClientRects().length > 0 &&
      !("disabled" in returnEl && (returnEl as HTMLButtonElement).disabled)
    ) {
      returnEl.focus({ preventScroll: true });
      return;
    }
    scrollRef.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const wasOpen = prevFindOpenRef.current;
    prevFindOpenRef.current = findOpen;
    if (findOpen && !wasOpen) {
      const active = document.activeElement;
      findReturnFocusRef.current =
        active instanceof HTMLElement && active !== document.body ? active : null;
      findInputRef.current?.focus({ preventScroll: true });
      findInputRef.current?.select();
    } else if (!findOpen && wasOpen) {
      const active = document.activeElement;
      if (!active || active === document.body) {
        const returnEl = findReturnFocusRef.current;
        findReturnFocusRef.current = null;
        if (
          returnEl &&
          returnEl.isConnected &&
          returnEl.closest("[hidden],[inert]") === null &&
          returnEl.getClientRects().length > 0 &&
          !("disabled" in returnEl && (returnEl as HTMLButtonElement).disabled)
        ) {
          returnEl.focus({ preventScroll: true });
        } else {
          scrollRef.current?.focus({ preventScroll: true });
        }
      }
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
    const marginY = Math.min(56, hostRect.height * 0.2);
    const marginX = Math.min(32, hostRect.width * 0.15);
    const needsVertical =
      elRect.top < hostRect.top + marginY || elRect.bottom > hostRect.bottom - marginY;
    const needsHorizontal =
      elRect.left < hostRect.left + marginX || elRect.right > hostRect.right - marginX;
    if (!needsVertical && !needsHorizontal) return;
    const nextTop = needsVertical
      ? Math.max(0, host.scrollTop + elRect.top - hostRect.top - host.clientHeight / 3)
      : host.scrollTop;
    const maxLeft = Math.max(0, host.scrollWidth - host.clientWidth);
    const nextLeft = needsHorizontal
      ? Math.min(
          maxLeft,
          Math.max(
            0,
            host.scrollLeft +
              elRect.left -
              hostRect.left -
              Math.max(marginX, (host.clientWidth - elRect.width) / 2),
          ),
        )
      : host.scrollLeft;
    if (needsHorizontal) {
      host.scrollTo({
        top: nextTop,
        left: nextLeft,
        behavior: "instant",
      });
      if (Math.abs(host.scrollLeft - nextLeft) > 1) {
        host.scrollLeft = nextLeft;
      }
      if (needsVertical && Math.abs(host.scrollTop - nextTop) > 1) {
        host.scrollTop = nextTop;
      }
    } else {
      host.scrollTo({
        top: nextTop,
        left: nextLeft,
        behavior: "smooth",
      });
    }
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
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events may not support capture.
      }
    }
    panStateRef.current = null;
    setPanning(false);
  };

  const releaseRegionCaptureQuietly = (pointerId: number) => {
    const host = scrollRef.current;
    if (!host) return;
    try {
      if (host.hasPointerCapture(pointerId)) {
        host.releasePointerCapture(pointerId);
      }
    } catch {
      // Synthetic pointer events may not support capture.
    }
  };

  const clearRegionDraft = () => {
    regionDragRef.current = null;
    regionDraftRectRef.current = null;
    setRegionDraftState(null);
  };

  const hasActivePenPointer = (): boolean => {
    if (regionDragRef.current?.pointerType === "pen") return true;
    for (const entry of activeRegionPointersRef.current.values()) {
      if (entry.pointerType === "pen") return true;
    }
    return false;
  };

  const activeTouchEntries = () =>
    Array.from(activeRegionPointersRef.current.entries()).filter(
      ([, entry]) => entry.pointerType === "touch",
    );

  const syncPinchBaseline = (currentScale: number) => {
    const touches = activeTouchEntries();
    if (touches.length < 2) {
      pinchStateRef.current = null;
      return;
    }
    const [id1, p1] = touches[touches.length - 2]!;
    const [id2, p2] = touches[touches.length - 1]!;
    const current = pinchStateRef.current;
    if (current && current.pointerIds[0] === id1 && current.pointerIds[1] === id2) {
      return;
    }
    pinchStateRef.current = {
      pointerIds: [id1, id2],
      initialDistance: Math.hypot(p2.x - p1.x, p2.y - p1.y),
      initialScale: currentScale,
      lastMidX: (p1.x + p2.x) / 2,
      lastMidY: (p1.y + p2.y) / 2,
    };
  };

  const resetAllRegionGestures = () => {
    for (const pointerId of activeRegionPointersRef.current.keys()) {
      releaseRegionCaptureQuietly(pointerId);
    }
    activeRegionPointersRef.current.clear();
    regionMultiTouchRef.current = false;
    pinchStateRef.current = null;
    clearRegionDraft();
  };

  const endRegionPointer = (
    pointerId: number,
    options: { readonly commit: boolean; readonly releaseCapture?: boolean },
  ) => {
    const entry = activeRegionPointersRef.current.get(pointerId);
    const drag = regionDragRef.current;
    if (!entry && (!drag || drag.pointerId !== pointerId)) return;
    activeRegionPointersRef.current.delete(pointerId);
    if (options.releaseCapture !== false) {
      releaseRegionCaptureQuietly(pointerId);
    }
    const remainingTouches = activeTouchEntries();
    if (remainingTouches.length < 2) {
      pinchStateRef.current = null;
    } else if (entry?.pointerType === "touch") {
      syncPinchBaseline(latestScaleRef.current);
    }
    if (regionMultiTouchRef.current && entry?.pointerType === "touch") {
      clearRegionDraft();
      if (remainingTouches.length === 0) {
        regionMultiTouchRef.current = false;
      }
      return;
    }
    if (!drag || drag.pointerId !== pointerId) return;
    const current = regionDraftRectRef.current;
    clearRegionDraft();
    if (!options.commit || !current) return;
    if (drag.scopeClient !== scopeClient || drag.scopeProjectId !== scopeProjectId) return;
    if (current[2] - current[0] < 0.015 || current[3] - current[1] < 0.015) return;
    handleCreateDraft({
      page: drag.pageIndex,
      rect: current,
      rects: [current],
      quote: "",
      kind: "region",
    });
  };

  const handleRegionPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(
        'button, input, textarea, select, a, [role="dialog"], [data-pdf-find-bar], [data-build-error-overlay], [data-build-progress-overlay], [contenteditable]',
      )
    ) {
      return;
    }
    // Palm rejection: ignore touch contacts while a stylus/pen drag is active.
    if (event.pointerType === "touch" && hasActivePenPointer()) return;

    activeRegionPointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      pointerType: event.pointerType,
    });

    if (event.pointerType === "touch") {
      const touches = activeTouchEntries();
      if (touches.length >= 2) {
        event.preventDefault();
        clearRegionDraft();
        regionMultiTouchRef.current = true;
        // Capture all active touch contacts on the viewer scroll host without releasing
        // prior captures, so multi-spread pinches never trigger lostpointercapture.
        for (const [touchId] of touches) {
          try {
            if (!event.currentTarget.hasPointerCapture(touchId)) {
              event.currentTarget.setPointerCapture(touchId);
            }
          } catch {
            // Synthetic pointer events may not support capture.
          }
        }
        syncPinchBaseline(latestScaleRef.current);
        return;
      }
      if (regionMultiTouchRef.current) return;
    }

    if (regionDragRef.current) return;
    const pageEl = target?.closest<HTMLElement>("[data-pdf-page]") ?? null;
    // A single finger starting in an inter-page gutter is left uncaptured so native
    // touch scrolling and momentum stay intact while still counting if a 2nd finger lands.
    if (!pageEl) return;
    const pageNumber = Number.parseInt(pageEl.dataset.pdfPage ?? "", 10);
    if (!Number.isFinite(pageNumber) || pageNumber < 1) return;
    const pageIndex = pageNumber - 1;
    const box = pageEl.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events may not support capture.
    }
    const x = clampUnit((event.clientX - box.left) / box.width);
    const y = clampUnit((event.clientY - box.top) / box.height);
    const initialRect: ManuscriptRect = [x, y, x, y];
    regionDragRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      pageIndex,
      pageEl,
      scopeClient,
      scopeProjectId,
      x,
      y,
    };
    regionDraftRectRef.current = initialRect;
    setRegionDraftState({ scopeClient, scopeProjectId, pageIndex, rect: initialRect });
  };

  const handleRegionPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" && hasActivePenPointer()) return;
    const tracked = activeRegionPointersRef.current.get(event.pointerId);
    if (tracked) {
      tracked.x = event.clientX;
      tracked.y = event.clientY;
      if (tracked.pointerType === "touch") {
        const touches = activeTouchEntries();
        if (touches.length >= 2) {
          syncPinchBaseline(latestScaleRef.current);
          const pinch = pinchStateRef.current;
          const p1 = pinch ? activeRegionPointersRef.current.get(pinch.pointerIds[0]) : undefined;
          const p2 = pinch ? activeRegionPointersRef.current.get(pinch.pointerIds[1]) : undefined;
          if (p1 && p2 && pinch) {
            const distance = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            const midX = (p1.x + p2.x) / 2;
            const midY = (p1.y + p2.y) / 2;
            if (distance > 0 && pinch.initialDistance >= 10) {
              const nextScale =
                Math.round(
                  Math.max(
                    PDF_MIN_ZOOM,
                    Math.min(PDF_MAX_ZOOM, pinch.initialScale * (distance / pinch.initialDistance)),
                  ) * 100,
                ) / 100;
              latestScaleRef.current = nextScale;
              setZoomMode(String(nextScale));
            }
            const host = scrollRef.current;
            if (host) {
              const dx = pinch.lastMidX - midX;
              const dy = pinch.lastMidY - midY;
              if (dx !== 0 || dy !== 0) {
                host.scrollTo({
                  left: Math.max(0, host.scrollLeft + dx),
                  top: Math.max(0, host.scrollTop + dy),
                  behavior: "instant",
                });
              }
            }
            pinch.lastMidX = midX;
            pinch.lastMidY = midY;
          }
          return;
        }
      }
    }
    if (regionMultiTouchRef.current && event.pointerType === "touch") return;
    const drag = regionDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.scopeClient !== scopeClient || drag.scopeProjectId !== scopeProjectId) {
      clearRegionDraft();
      return;
    }
    const box = drag.pageEl.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const x = clampUnit((event.clientX - box.left) / box.width);
    const y = clampUnit((event.clientY - box.top) / box.height);
    const nextRect: ManuscriptRect = [
      Math.min(drag.x, x),
      Math.min(drag.y, y),
      Math.max(drag.x, x),
      Math.max(drag.y, y),
    ];
    regionDraftRectRef.current = nextRect;
    setRegionDraftState({
      scopeClient,
      scopeProjectId,
      pageIndex: drag.pageIndex,
      rect: nextRect,
    });
  };

  const handleRegionPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" && hasActivePenPointer()) return;
    endRegionPointer(event.pointerId, { commit: true });
  };

  const handleRegionPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" && hasActivePenPointer()) return;
    endRegionPointer(event.pointerId, { commit: false });
  };

  const handleRegionLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Ignore bubbled lostpointercapture from child elements (e.g. a gutter child losing
    // implicit touch capture when the scroll host claims capture on pinch entry) and ignore
    // stale events when the host currently owns capture for this pointer.
    if (event.target !== event.currentTarget) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) return;
    endRegionPointer(event.pointerId, { commit: false, releaseCapture: false });
  };

  const handleScrollHostPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    handlePanDown(event);
    if (effectiveTool === "region") {
      handleRegionPointerDown(event);
    }
  };

  const handleScrollHostPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    handlePanMove(event);
    if (effectiveTool === "region") {
      handleRegionPointerMove(event);
    }
  };

  const handleScrollHostPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    handlePanUp(event);
    if (effectiveTool === "region") {
      handleRegionPointerUp(event);
    }
  };

  const handleScrollHostPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    handlePanUp(event);
    if (effectiveTool === "region") {
      handleRegionPointerCancel(event);
    }
  };

  const handleScrollHostLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    handlePanUp(event);
    if (effectiveTool === "region") {
      handleRegionLostPointerCapture(event);
    }
  };

  const gestureCleanupRef = useRef({ endRegionPointer, resetAllRegionGestures });
  useLayoutEffect(() => {
    gestureCleanupRef.current = { endRegionPointer, resetAllRegionGestures };
  });

  const prevGestureScopeRef = useRef({ scopeClient, scopeProjectId });
  useEffect(() => {
    const scopeChanged =
      prevGestureScopeRef.current.scopeClient !== scopeClient ||
      prevGestureScopeRef.current.scopeProjectId !== scopeProjectId;
    prevGestureScopeRef.current = { scopeClient, scopeProjectId };
    if (effectiveTool !== "region" || scopeChanged) {
      gestureCleanupRef.current.resetAllRegionGestures();
    }
  }, [effectiveTool, scopeClient, scopeProjectId]);

  useEffect(() => {
    const onWindowPointerEnd = (event: PointerEvent) => {
      if (!activeRegionPointersRef.current.has(event.pointerId)) return;
      gestureCleanupRef.current.endRegionPointer(event.pointerId, { commit: false });
    };
    const onWindowBlur = () => {
      gestureCleanupRef.current.resetAllRegionGestures();
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        gestureCleanupRef.current.resetAllRegionGestures();
      }
    };
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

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
        onPointerDown={handleScrollHostPointerDown}
        onPointerMove={handleScrollHostPointerMove}
        onPointerUp={handleScrollHostPointerUp}
        onPointerCancel={handleScrollHostPointerCancel}
        onLostPointerCapture={handleScrollHostLostPointerCapture}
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
            <span className="font-medium text-foreground">
              {formatBuildProgressPhase(buildState.progress, gt)}
            </span>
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
                  regionDraft={
                    activeRegionDraft && activeRegionDraft.pageIndex === index
                      ? activeRegionDraft.rect
                      : null
                  }
                  tool={effectiveTool}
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

      {findOpen ? (
        <div
          data-pdf-find-bar
          onKeyDown={(event) => {
            if (
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229 ||
              event.nativeEvent.keyCode === 229
            ) {
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onFindOpenChange(false);
              restoreFocusAfterFindClose();
            }
          }}
          className="pointer-events-auto absolute top-3 right-3 z-20 flex w-fit max-w-[calc(100%-24px)] items-center gap-1 rounded-lg border border-border bg-card/95 p-1.5 shadow-md backdrop-blur-xs"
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
                if (
                  event.defaultPrevented ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  event.nativeEvent.keyCode === 229
                ) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  stepMatch(event.shiftKey ? -1 : 1);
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
            onClick={() => {
              onFindOpenChange(false);
              restoreFocusAfterFindClose();
            }}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}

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
