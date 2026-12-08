import { diffArrays } from "diff";
import { textHunks, type Hunk } from "./ot.ts";

// Three-way merge: by lines first, then characters within colliding lines.
// Colliding passages keep Overleaf's text and return the local version to restore.

export interface Conflict {
  ours: string;
  theirs: string;
  before: string;
  after: string;
}

const CONTEXT = 80;
type Change<T> = { at: number; remove: number; insert: T; side: 0 | 1 };

// Overlapping or adjacent edits from opposite sides conflict (`b` never starts before `a`).
function clash(a: { at: number; remove: number }, b: { at: number; remove: number }) {
  return a.remove ? b.at <= a.at + a.remove : b.at === a.at;
}

function cluster<T>(
  changes: Change<T>[],
  collide: (a: Change<T>, b: Change<T>) => boolean = clash,
) {
  const sorted = [...changes].sort((a, b) => a.at - b.at || a.remove - b.remove || a.side - b.side);
  const clusters: { start: number; stop: number; items: Change<T>[] }[] = [];
  for (const change of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && last.items.some((item) => item.side !== change.side && collide(item, change))) {
      last.items.push(change);
      last.stop = Math.max(last.stop, change.at + change.remove);
    } else {
      clusters.push({ start: change.at, stop: change.at + change.remove, items: [change] });
    }
  }
  return clusters;
}

const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) || [];

function lineChanges(base: string[], other: string[], side: 0 | 1): Change<string[]>[] {
  const changes: Change<string[]>[] = [];
  let at = 0;
  let pending: Change<string[]> | null = null;
  for (const part of diffArrays(base, other)) {
    if (part.added) {
      pending ??= { at, remove: 0, insert: [], side };
      pending.insert.push(...part.value);
    } else if (part.removed) {
      pending ??= { at, remove: 0, insert: [], side };
      pending.remove += part.value.length;
      at += part.value.length;
    } else {
      if (pending) changes.push(pending);
      pending = null;
      at += part.value.length;
    }
  }
  if (pending) changes.push(pending);
  return changes;
}

export function merge3(
  base: string,
  ours: string,
  theirs: string,
): { text: string; conflicts: Conflict[] } {
  if (ours === theirs || base === ours) return { text: theirs, conflicts: [] };
  if (base === theirs) return { text: ours, conflicts: [] };
  const B = lines(base);
  const mine = lineChanges(B, lines(ours), 0);
  const key = (change: Change<string[]>) =>
    `${change.at}\0${change.remove}\0${change.insert.join("")}`;
  const shared = new Set(mine.map(key));
  const changes = [
    ...mine,
    ...lineChanges(B, lines(theirs), 1).filter((change) => !shared.has(key(change))),
  ];
  let text = "";
  let cursor = 0;
  const conflicts: Conflict[] = [];
  for (const { start, stop, items } of cluster(changes)) {
    text += B.slice(cursor, start).join("");
    const version = (side: 0 | 1) => {
      let out = "";
      let at = start;
      for (const change of items) {
        if (change.side === side) {
          out += B.slice(at, change.at).join("") + change.insert.join("");
          at = change.at + change.remove;
        }
      }
      return out + B.slice(at, stop).join("");
    };
    const first = items[0]!;
    if (items.every((item) => item.side === first.side)) {
      text += version(first.side);
    } else {
      const merged = mergeCharacters(B.slice(start, stop).join(""), version(0), version(1));
      for (const conflict of merged.conflicts) {
        conflicts.push({
          ...conflict,
          before: (text + conflict.before).slice(-CONTEXT),
          after: (conflict.after + B.slice(stop).join("")).slice(0, CONTEXT),
        });
      }
      text += merged.text;
    }
    cursor = stop;
  }
  return { text: text + B.slice(cursor).join(""), conflicts };
}

// Character edits join only when separated by whitespace or a single-line break;
// closer edits conflict rather than guessing across diff splits.
function mergeCharacters(
  base: string,
  ours: string,
  theirs: string,
): { text: string; conflicts: Conflict[] } {
  if (ours === theirs) return { text: theirs, conflicts: [] };
  const theirChanges = textHunks(base, theirs);
  const key = (hunk: Hunk) => `${hunk.at}\0${hunk.remove}\0${hunk.insert}`;
  const theirKeys = new Set(theirChanges.map(key));
  const changes: Change<string>[] = [
    ...textHunks(base, ours)
      .filter((hunk) => !theirKeys.has(key(hunk)))
      .map((hunk) => ({
        at: hunk.at,
        remove: hunk.remove.length,
        insert: hunk.insert,
        side: 0 as const,
      })),
    ...theirChanges.map((hunk) => ({
      at: hunk.at,
      remove: hunk.remove.length,
      insert: hunk.insert,
      side: 1 as const,
    })),
  ];
  const multiline = (change: Change<string>) =>
    /\n/.test(change.insert + base.slice(change.at, change.at + change.remove));
  const apart = (a: Change<string>, b: Change<string>) => {
    if (b.at < a.at + a.remove) return true;
    const gap = base.slice(a.at + a.remove, b.at);
    return !(/[ \t]/.test(gap) || (gap.includes("\n") && !multiline(a) && !multiline(b)));
  };
  let text = "";
  let cursor = 0;
  const conflicts: Conflict[] = [];
  for (const { start, stop, items } of cluster(changes, apart)) {
    text += base.slice(cursor, start);
    const version = (side: 0 | 1) => {
      let out = "";
      let at = start;
      for (const change of items) {
        if (change.side === side) {
          out += base.slice(at, change.at) + change.insert;
          at = change.at + change.remove;
        }
      }
      return out + base.slice(at, stop);
    };
    const first = items[0]!;
    if (items.every((item) => item.side === first.side)) {
      text += version(first.side);
    } else {
      const mineText = version(0);
      const theirsText = version(1);
      if (mineText !== theirsText) {
        conflicts.push({
          ours: mineText,
          theirs: theirsText,
          before: text,
          after: base.slice(stop),
        });
      }
      text += theirsText;
    }
    cursor = stop;
  }
  return { text: text + base.slice(cursor), conflicts };
}

/** Puts the author's version of a passage back where Overleaf's now is,
 *  if that passage can still be found without doubt. */
export function restore(text: string, conflict: Conflict): string | null {
  const { ours, theirs, before, after } = conflict;
  // Whole-file deletion has no surrounding context; unambiguous only while empty.
  if (!theirs && !before && !after) return text === "" ? ours : null;
  const places: number[] = [];
  if (theirs) {
    for (let at = text.indexOf(theirs); at >= 0; at = text.indexOf(theirs, at + 1)) places.push(at);
  } else {
    for (
      let at = text.indexOf(before + after);
      at >= 0;
      at = text.indexOf(before + after, at + 1)
    ) {
      places.push(at + before.length);
    }
  }
  const fits = (at: number) =>
    text.slice(Math.max(0, at - before.length), at) === before &&
    text.slice(at + theirs.length, at + theirs.length + after.length) === after;
  const exact = places.filter(fits);
  const at =
    exact.length === 1
      ? exact[0]!
      : !exact.length && places.length === 1 && theirs
        ? places[0]!
        : -1;
  return at < 0 ? null : text.slice(0, at) + ours + text.slice(at + theirs.length);
}
