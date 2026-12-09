import {
  canonicalGroup,
  NOTE_GROUPS,
  type Annotation,
  type CanonicalNoteGroup,
  type NormalizedRect,
  type NoteGroup,
  type PageReadingLayout,
} from "@papilot/contracts";

export type PartialGroupInstructions = Partial<Record<CanonicalNoteGroup, string>>;

export const GROUP_INSTRUCTIONS_PROMPT =
  "Color groups are labels only, with no built-in meaning. Apply the author's instructions for this message to every marked location in each named color group. Never infer an editing action from a color. If a group's intended treatment is unclear, ask the author.";

export const isNoteGroup = (value: unknown): value is NoteGroup =>
  value === "blue" || NOTE_GROUPS.includes(value as CanonicalNoteGroup);

export function regroupAnnotation<T extends { group?: NoteGroup; groupInstruction?: string }>(
  note: T,
  group: unknown,
  instruction?: string,
): T {
  if (group !== null && !isNoteGroup(group)) throw new Error("Invalid annotation group.");
  const target = group === null ? undefined : canonicalGroup(group);
  if ((note.group && canonicalGroup(note.group)) === target) return note;
  const next = { ...note };
  delete next.group;
  delete next.groupInstruction;
  if (target) {
    next.group = target;
    if (instruction) next.groupInstruction = instruction;
  }
  return next;
}

export function sameAnnotationGroup(
  note: { group?: NoteGroup | null; groupInstruction?: string },
  other: { group?: NoteGroup | null; groupInstruction?: string },
): boolean {
  return (
    (note.group ? canonicalGroup(note.group) : null) ===
      (other.group ? canonicalGroup(other.group) : null) &&
    (note.groupInstruction || "") === (other.groupInstruction || "")
  );
}

export function parseGroupInstructions(value: unknown): PartialGroupInstructions {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Use valid instructions for each color group.");
  }
  const result: PartialGroupInstructions = {};
  for (const [key, text] of Object.entries(value)) {
    if (!isNoteGroup(key) || typeof text !== "string") {
      throw new Error("Use valid instructions for each color group.");
    }
    const group = canonicalGroup(key);
    const trimmed = text.trim();
    if (result[group] && result[group] !== trimmed) {
      throw new Error("Use one instruction for each color group.");
    }
    if (trimmed) result[group] = trimmed;
  }
  return result;
}

export const groupsWithoutInstructions = (
  notes: ReadonlyArray<{ group?: NoteGroup; comment: string; kind?: string }>,
  instructions: PartialGroupInstructions,
): CanonicalNoteGroup[] =>
  NOTE_GROUPS.filter(
    (group) =>
      !instructions[group]?.trim() &&
      notes.some(
        (note) =>
          note.group &&
          canonicalGroup(note.group) === group &&
          !note.comment.trim() &&
          note.kind !== "delete",
      ),
  );

export function noteGroups<T extends { group?: NoteGroup }>(notes: readonly T[]) {
  return NOTE_GROUPS.flatMap((group) => {
    const entries = notes.flatMap((note, index) =>
      note.group && canonicalGroup(note.group) === group ? [{ note, index }] : [],
    );
    return entries.length ? [{ group, entries }] : [];
  });
}

export const NOTE_SORT_MODES = ["original", "position", "newest"] as const;
export type NoteSortMode = (typeof NOTE_SORT_MODES)[number];
export const isNoteSortMode = (value: unknown): value is NoteSortMode =>
  typeof value === "string" && NOTE_SORT_MODES.includes(value as NoteSortMode);

export interface NoteEntry<T> {
  note: T;
  index: number;
}

export type SortableAnnotation = Pick<
  Annotation,
  "id" | "key" | "page" | "rect" | "rects" | "createdAt"
>;

export type PageReadingLayouts =
  | ReadonlyMap<number, PageReadingLayout>
  | Readonly<Record<number, PageReadingLayout>>;

const SAME_LINE_TOP_TOLERANCE = 0.004;
const SAME_LINE_OVERLAP_TOP_TOLERANCE = 0.008;
const MAX_SINGLE_LINE_HEIGHT = 0.04;
const SPAN_TOLERANCE = 0.002;

const compareId = (a: { note: { id: string } }, b: { note: { id: string } }) =>
  a.note.id < b.note.id ? -1 : a.note.id > b.note.id ? 1 : 0;

function normalizeRect([x0, y0, x1, y1]: NormalizedRect): [number, number, number, number] {
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

export function anchorRect(
  note: Pick<Annotation, "rect" | "rects">,
): [number, number, number, number] {
  return normalizeRect(note.rects && note.rects.length > 0 ? note.rects[0]! : note.rect);
}

function pageLayout(
  layouts: PageReadingLayouts | undefined,
  page: number,
): PageReadingLayout | undefined {
  if (!layouts) return undefined;
  return layouts instanceof Map
    ? layouts.get(page)
    : (layouts as Readonly<Record<number, PageReadingLayout>>)[page];
}

function readingSlot(
  rect: readonly [number, number, number, number],
  layout?: PageReadingLayout,
): [number, number] {
  if (!layout) return [0, 0];
  const [left, top] = rect;
  let band = 0;
  for (const [a, b] of layout.spanning) {
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    if (top < start - SPAN_TOLERANCE) break;
    if (top <= end + SPAN_TOLERANCE) return [band + 1, 0];
    band += 2;
  }
  return [band, left >= layout.gutter ? 1 : 0];
}

interface PositionedEntry<T extends SortableAnnotation> {
  entry: NoteEntry<T>;
  page: number;
  band: number;
  column: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function sameVisualLine<T extends SortableAnnotation>(
  anchorItem: PositionedEntry<T>,
  item: PositionedEntry<T>,
): boolean {
  const topDiff = item.top - anchorItem.top;
  if (topDiff <= SAME_LINE_TOP_TOLERANCE) return true;
  if (topDiff > SAME_LINE_OVERLAP_TOP_TOLERANCE) return false;
  const anchorHeight = anchorItem.bottom - anchorItem.top;
  const itemHeight = item.bottom - item.top;
  if (
    anchorHeight <= 0 ||
    itemHeight <= 0 ||
    anchorHeight > MAX_SINGLE_LINE_HEIGHT ||
    itemHeight > MAX_SINGLE_LINE_HEIGHT
  ) {
    return false;
  }
  const anchorMid = (anchorItem.top + anchorItem.bottom) / 2;
  const itemMid = (item.top + item.bottom) / 2;
  return Math.abs(itemMid - anchorMid) <= Math.min(anchorHeight, itemHeight) * 0.45;
}

function sortBucket<T extends SortableAnnotation>(items: PositionedEntry<T>[]): NoteEntry<T>[] {
  const byTop = [...items].sort(
    (a, b) =>
      a.top - b.top ||
      a.left - b.left ||
      a.bottom - b.bottom ||
      a.right - b.right ||
      a.entry.index - b.entry.index ||
      compareId(a.entry, b.entry),
  );
  const used = new Array<boolean>(byTop.length).fill(false);
  const result: NoteEntry<T>[] = [];
  for (let i = 0; i < byTop.length; i++) {
    if (used[i]) continue;
    const anchorItem = byTop[i]!;
    used[i] = true;
    const row: PositionedEntry<T>[] = [anchorItem];
    for (
      let j = i + 1;
      j < byTop.length && byTop[j]!.top - anchorItem.top <= SAME_LINE_OVERLAP_TOP_TOLERANCE;
      j++
    ) {
      if (used[j] || !sameVisualLine(anchorItem, byTop[j]!)) continue;
      used[j] = true;
      row.push(byTop[j]!);
    }
    row.sort(
      (a, b) =>
        a.left - b.left ||
        a.top - b.top ||
        a.bottom - b.bottom ||
        a.right - b.right ||
        a.entry.index - b.entry.index ||
        compareId(a.entry, b.entry),
    );
    for (const item of row) result.push(item.entry);
  }
  return result;
}

export function sortNoteEntries<T extends SortableAnnotation>(
  entries: readonly NoteEntry<T>[],
  mode: NoteSortMode,
  currentKey?: string,
  layouts?: PageReadingLayouts,
): NoteEntry<T>[] {
  if (mode === "original") {
    return [...entries].sort((a, b) => a.index - b.index || compareId(a, b));
  }
  if (mode === "newest") {
    return [...entries].sort((a, b) => {
      const aTime = Number.isFinite(a.note.createdAt) ? a.note.createdAt : -Infinity;
      const bTime = Number.isFinite(b.note.createdAt) ? b.note.createdAt : -Infinity;
      return (
        (aTime !== bTime ? (bTime > aTime ? 1 : -1) : 0) || b.index - a.index || compareId(a, b)
      );
    });
  }
  const confirmed: PositionedEntry<T>[] = [];
  const unconfirmed: NoteEntry<T>[] = [];
  for (const entry of entries) {
    if (currentKey === undefined || entry.note.key !== currentKey) {
      unconfirmed.push(entry);
      continue;
    }
    const rect = anchorRect(entry.note);
    const [band, column] = readingSlot(rect, pageLayout(layouts, entry.note.page));
    confirmed.push({
      entry,
      page: entry.note.page,
      band,
      column,
      left: rect[0],
      top: rect[1],
      right: rect[2],
      bottom: rect[3],
    });
  }
  const buckets = new Map<string, PositionedEntry<T>[]>();
  const bucketKeys: { key: string; page: number; band: number; column: number }[] = [];
  for (const item of confirmed) {
    const key = `${item.page}:${item.band}:${item.column}`;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      bucketKeys.push({ key, page: item.page, band: item.band, column: item.column });
    }
    list.push(item);
  }
  bucketKeys.sort((a, b) => a.page - b.page || a.band - b.band || a.column - b.column);
  const ordered: NoteEntry<T>[] = [];
  for (const { key } of bucketKeys) ordered.push(...sortBucket(buckets.get(key) ?? []));
  unconfirmed.sort((a, b) => a.index - b.index || compareId(a, b));
  ordered.push(...unconfirmed);
  return ordered;
}

export function groupNoteEntries<T extends SortableAnnotation & { group?: NoteGroup }>(
  entries: readonly NoteEntry<T>[],
  mode: NoteSortMode,
  currentKey?: string,
  layouts?: PageReadingLayouts,
) {
  return NOTE_GROUPS.flatMap((group) => {
    const members = entries.filter(
      ({ note }) => note.group && canonicalGroup(note.group) === group,
    );
    return members.length
      ? [{ group, entries: sortNoteEntries(members, mode, currentKey, layouts) }]
      : [];
  });
}
