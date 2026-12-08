import { msg, type Msg } from "gt-i18n";
import type {
  AnnotationColorGroup,
  ManuscriptAnnotation,
  ManuscriptClient,
} from "../../client/manuscriptClient";

export type PdfTool =
  | "select"
  | "note"
  | "magic"
  | "region"
  | "point"
  | "delete"
  | "source"
  | "hand";

export const TOOL_KEYS: Readonly<Record<string, PdfTool>> = {
  v: "select",
  t: "note",
  q: "magic",
  m: "region",
  p: "point",
  d: "delete",
  e: "source",
  h: "hand",
};

export interface QuickNoteStamp {
  readonly id: string;
  readonly label: string | Msg;
  readonly instruction: string | Msg;
}

export const PRESET_STAMPS: ReadonlyArray<QuickNoteStamp> = [
  {
    id: "polish",
    label: msg("Polish"),
    instruction: msg(
      "Polish only this sentence: fix grammar, wording and tone without changing its meaning or length.",
    ),
  },
  {
    id: "tighten",
    label: msg("Shorten"),
    instruction: msg("Say this more concisely: cut repetition and filler, and keep the meaning."),
  },
  {
    id: "runt",
    label: msg("Runt"),
    instruction: msg(
      "The last line of this paragraph holds only a word or two. Reword slightly to pull it back.",
    ),
  },
  {
    id: "connect",
    label: msg("Connect"),
    instruction: msg(
      "This does not follow from the previous sentence. Add a transition, or refer back to what came before.",
    ),
  },
  {
    id: "verify",
    label: msg("Verify"),
    instruction: msg(
      "Check this against the cited work or the original source. Change it only if it is wrong, and say what you checked.",
    ),
  },
];

const BASE_PDF_TOOL_ARIA_KEYSHORTCUTS = [
  ...Object.keys(TOOL_KEYS).map((key) => key.toUpperCase()),
  "Space",
];

/**
 * Space-delimited ARIA keyshortcuts string matching `composerFocusRedirect.ts`'s
 * `isKeyClaimedInPath` / `isKeyClaimedByVisibleActiveSurface` checks. Only advertises
 * stamp digit keys (`0` plus active stamp slots) while Magic Pen is active.
 */
export function pdfToolAriaKeyshortcuts(
  tool: PdfTool,
  stampCount: number = PRESET_STAMPS.length,
): string {
  if (tool !== "magic") {
    return BASE_PDF_TOOL_ARIA_KEYSHORTCUTS.join(" ");
  }
  const digits = [
    "0",
    ...Array.from({ length: Math.min(9, stampCount) }, (_, idx) => String(idx + 1)),
  ];
  return [...BASE_PDF_TOOL_ARIA_KEYSHORTCUTS, ...digits].join(" ");
}

export const PDF_TOOL_ARIA_KEYSHORTCUTS = pdfToolAriaKeyshortcuts("magic");

export const COLOR_GROUPS: ReadonlyArray<{
  readonly id: AnnotationColorGroup;
  readonly label: string | Msg;
  readonly swatchClass: string;
}> = [
  { id: "yellow", label: msg("Yellow"), swatchClass: "bg-amber-400" },
  { id: "green", label: msg("Green"), swatchClass: "bg-emerald-500" },
  { id: "purple", label: msg("Purple"), swatchClass: "bg-purple-500" },
  { id: "orange", label: msg("Orange"), swatchClass: "bg-orange-500" },
  { id: "red", label: msg("Red"), swatchClass: "bg-rose-500" },
];

export function stampSlotKey(index: number): string {
  return String((index + 1) % 10);
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="menu"],[role="dialog"]',
    ),
  );
}

export function hasOpenModalDialog(doc: Document): boolean {
  return Boolean(doc.querySelector('dialog[open],[aria-modal="true"]'));
}

export type ToolShortcutAction =
  | { readonly kind: "tool"; readonly tool: PdfTool }
  | { readonly kind: "hand-hold" }
  | { readonly kind: "reset" }
  | { readonly kind: "stamp-lock"; readonly slot: number | null }
  | { readonly kind: "undo" }
  | { readonly kind: "redo" };

export interface ShortcutKeyEventLike {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
}

export function resolveToolShortcut(
  event: ShortcutKeyEventLike,
  state: {
    readonly tool: PdfTool;
    readonly lockedStamp: number | null;
    readonly stampCount: number;
    readonly sourceToolEnabled: boolean;
    readonly disabled?: boolean;
    readonly isButtonTarget?: boolean;
  },
): ToolShortcutAction | null {
  if (event.defaultPrevented || event.isComposing) return null;

  const mod = event.metaKey || event.ctrlKey;
  if (mod && !event.altKey) {
    const lower = event.key.toLowerCase();
    if (lower === "z") {
      return event.shiftKey ? { kind: "redo" } : { kind: "undo" };
    }
    if (event.ctrlKey && !event.metaKey && !event.shiftKey && lower === "y") {
      return { kind: "redo" };
    }
    return null;
  }

  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
    return null;
  }

  if (event.code === "Space") {
    if (state.isButtonTarget) return null;
    return { kind: "hand-hold" };
  }

  if (event.key === "Escape") {
    if (state.tool === "select" && state.lockedStamp === null) return null;
    return { kind: "reset" };
  }

  if (!state.disabled && state.tool === "magic" && /^[0-9]$/.test(event.key)) {
    if (event.key === "0") {
      return { kind: "stamp-lock", slot: null };
    }
    const index = Number(event.key) - 1;
    if (index >= 0 && index < state.stampCount) {
      return { kind: "stamp-lock", slot: index };
    }
    return null;
  }

  const nextTool = TOOL_KEYS[event.key.toLowerCase()];
  if (!nextTool) return null;
  if (nextTool === "source" && !state.sourceToolEnabled) return null;
  if (state.disabled && nextTool !== "select" && nextTool !== "hand" && nextTool !== "source") {
    return null;
  }
  return { kind: "tool", tool: nextTool };
}

export type AnnotationHistoryEntry =
  | { readonly kind: "create"; readonly annotation: ManuscriptAnnotation }
  | { readonly kind: "delete"; readonly annotation: ManuscriptAnnotation };

export interface AnnotationHistoryState {
  readonly past: ReadonlyArray<AnnotationHistoryEntry>;
  readonly future: ReadonlyArray<AnnotationHistoryEntry>;
}

export const EMPTY_ANNOTATION_HISTORY: AnnotationHistoryState = {
  past: [],
  future: [],
};

export function pushAnnotationHistory(
  state: AnnotationHistoryState,
  entry: AnnotationHistoryEntry,
): AnnotationHistoryState {
  return {
    past: [...state.past.slice(-49), entry],
    future: [],
  };
}

export function popUndoEntry(state: AnnotationHistoryState): {
  readonly entry: AnnotationHistoryEntry | null;
  readonly next: AnnotationHistoryState;
} {
  const entry = state.past[state.past.length - 1] ?? null;
  if (!entry) return { entry: null, next: state };
  return {
    entry,
    next: {
      past: state.past.slice(0, -1),
      future: [entry, ...state.future],
    },
  };
}

export function popRedoEntry(state: AnnotationHistoryState): {
  readonly entry: AnnotationHistoryEntry | null;
  readonly next: AnnotationHistoryState;
} {
  const entry = state.future[0] ?? null;
  if (!entry) return { entry: null, next: state };
  return {
    entry,
    next: {
      past: [...state.past, entry],
      future: state.future.slice(1),
    },
  };
}

export interface ScopedAnnotationHistoryBucket {
  readonly client: ManuscriptClient;
  readonly projectId: string | null;
  readonly state: AnnotationHistoryState;
}

export type ScopedAnnotationHistoryStore = ReadonlyArray<ScopedAnnotationHistoryBucket>;

export const EMPTY_SCOPED_HISTORY: ScopedAnnotationHistoryStore = [];

export function readScopedHistory(
  store: ScopedAnnotationHistoryStore,
  client: ManuscriptClient,
  projectId: string | null,
): AnnotationHistoryState {
  return (
    store.find((bucket) => bucket.client === client && bucket.projectId === projectId)?.state ??
    EMPTY_ANNOTATION_HISTORY
  );
}

function writeScopedHistory(
  store: ScopedAnnotationHistoryStore,
  client: ManuscriptClient,
  projectId: string | null,
  state: AnnotationHistoryState,
): ScopedAnnotationHistoryStore {
  const index = store.findIndex(
    (bucket) => bucket.client === client && bucket.projectId === projectId,
  );
  if (index < 0) {
    return [...store, { client, projectId, state }];
  }
  return store.map((bucket, idx) => (idx === index ? { client, projectId, state } : bucket));
}

export function pushScopedHistory(
  store: ScopedAnnotationHistoryStore,
  client: ManuscriptClient,
  projectId: string | null,
  entry: AnnotationHistoryEntry,
): ScopedAnnotationHistoryStore {
  const current = readScopedHistory(store, client, projectId);
  return writeScopedHistory(store, client, projectId, pushAnnotationHistory(current, entry));
}

export function popScopedUndo(
  store: ScopedAnnotationHistoryStore,
  client: ManuscriptClient,
  projectId: string | null,
): {
  readonly entry: AnnotationHistoryEntry | null;
  readonly next: ScopedAnnotationHistoryStore;
} {
  const current = readScopedHistory(store, client, projectId);
  const { entry, next } = popUndoEntry(current);
  if (!entry) return { entry: null, next: store };
  return { entry, next: writeScopedHistory(store, client, projectId, next) };
}

export function popScopedRedo(
  store: ScopedAnnotationHistoryStore,
  client: ManuscriptClient,
  projectId: string | null,
): {
  readonly entry: AnnotationHistoryEntry | null;
  readonly next: ScopedAnnotationHistoryStore;
} {
  const current = readScopedHistory(store, client, projectId);
  const { entry, next } = popRedoEntry(current);
  if (!entry) return { entry: null, next: store };
  return { entry, next: writeScopedHistory(store, client, projectId, next) };
}

export function updateScopedHistoryAnnotation(
  store: ScopedAnnotationHistoryStore,
  client: ManuscriptClient,
  projectId: string | null,
  updated: ManuscriptAnnotation,
): ScopedAnnotationHistoryStore {
  const current = readScopedHistory(store, client, projectId);
  let changed = false;
  const mapEntries = (
    entries: ReadonlyArray<AnnotationHistoryEntry>,
  ): ReadonlyArray<AnnotationHistoryEntry> =>
    entries.map((entry) => {
      if (entry.annotation.id !== updated.id) return entry;
      changed = true;
      return { ...entry, annotation: updated };
    });
  const past = mapEntries(current.past);
  const future = mapEntries(current.future);
  if (!changed) return store;
  return writeScopedHistory(store, client, projectId, { past, future });
}

export class ScopedOperationQueue {
  private readonly tails = new WeakMap<object, Map<string, Promise<void>>>();

  enqueue<T>(client: object, projectId: string | null, task: () => Promise<T>): Promise<T> {
    const scopeKey = projectId ?? "\0";
    let byProject = this.tails.get(client);
    if (!byProject) {
      byProject = new Map();
      this.tails.set(client, byProject);
    }
    const previous = byProject.get(scopeKey) ?? Promise.resolve();
    const result = previous.then(task, task);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    byProject.set(scopeKey, settled);
    void settled.finally(() => {
      if (byProject.get(scopeKey) === settled) {
        byProject.delete(scopeKey);
      }
    });
    return result;
  }
}
