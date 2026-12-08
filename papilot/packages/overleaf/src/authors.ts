import { textHunks } from "./ot.ts";
import { systemClock } from "./types.ts";

export interface Span {
  from: number;
  to: number;
  user: string;
  at: number;
}

/** Moves spans from `before` into `after`; removed text shrinks spans, and
 *  inserted text belongs to `user` (or no one when omitted). */
export function carry(
  before: string,
  after: string,
  spans: Span[],
  user?: string,
  at = systemClock.now(),
): Span[] {
  if (before === after) return spans;
  const hunks = textHunks(before, after);
  const place = (position: number) => {
    let shift = 0;
    for (const hunk of hunks) {
      if (position <= hunk.at) break;
      if (position < hunk.at + hunk.remove.length) return hunk.at + shift;
      shift += hunk.insert.length - hunk.remove.length;
    }
    return position + shift;
  };
  const inserted: [number, number][] = [];
  let shift = 0;
  for (const hunk of hunks) {
    if (hunk.insert) inserted.push([hunk.at + shift, hunk.at + shift + hunk.insert.length]);
    shift += hunk.insert.length - hunk.remove.length;
  }
  const moved: Span[] = [];
  for (const span of spans) {
    let from = place(span.from);
    const to = place(span.to);
    // Text inserted inside a span splits it rather than attributing to the old author.
    for (const [start, end] of inserted) {
      if (end <= from || start >= to) continue;
      if (start > from) moved.push({ ...span, from, to: start });
      from = Math.max(from, end);
    }
    if (to > from) moved.push({ ...span, from, to });
  }
  if (user) {
    for (const [from, to] of inserted) moved.push({ from, to, user, at });
  }
  return tidy(moved);
}

/** Spans in order, touching spans of one user joined. */
export function tidy(spans: Span[]): Span[] {
  const sorted = spans
    .filter((span) => span.to > span.from)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Span[] = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last && last.user === span.user && span.from <= last.to) {
      last.to = Math.max(last.to, span.to);
      last.at = Math.max(last.at, span.at);
    } else {
      out.push({ ...span });
    }
  }
  return out;
}
