// @effect-diagnostics nodeBuiltinImport:off -- Pure Node log reader in @papilot/latex.
import * as NodeFS from "node:fs";
import type { BuildProgressStep } from "@papilot/contracts";

export interface RawBuildProgress {
  step: BuildProgressStep;
  pass: number;
  pages: number;
  total: number | null;
}

const RUN = /^Run number (\d+) of rule '([^']+)'/;
const WRITTEN = /^Output written on .*?\((\d+) pages?\b/;
const PAGE = /\[-?\d+(?:\.-?\d+)*(?=[\]\s{<(])/g;
export const MAX_PROGRESS_LINE_CHARS = 16 * 1024;
const PARTIAL_TOKEN_TAIL_CHARS = 64;

export interface ProgressFeed {
  (chunk: Buffer): void;
  readonly bufferedLength: () => number;
}

export function progressReader(
  report: (progress: RawBuildProgress) => void,
  total: number | null,
  maxLineChars: number = MAX_PROGRESS_LINE_CHARS,
): ProgressFeed {
  const limit = Math.max(PARTIAL_TOKEN_TAIL_CHARS, maxLineChars);
  const state: RawBuildProgress = { step: "tex", pass: 0, pages: 0, total };
  let line = "";
  let scanned = 0;
  let lineTruncated = false;
  const pages = (text: string, from: number) => {
    if (state.step !== "tex" || state.pass === 0) return text.length;
    PAGE.lastIndex = from;
    let end = from;
    while (PAGE.exec(text)) {
      state.pages++;
      end = PAGE.lastIndex;
    }
    const open = text.lastIndexOf("[");
    return open >= end && /^\[-?[\d.]*$/.test(text.slice(open)) ? open : text.length;
  };
  const trimUnterminatedLine = () => {
    if (line.length <= limit) return;
    // Keep any unscanned partial page token tail while discarding already-scanned prefix bytes.
    const keepFrom = Math.min(
      Math.max(scanned, line.length - PARTIAL_TOKEN_TAIL_CHARS),
      line.length,
    );
    const tail = line.slice(keepFrom);
    line = tail.length > limit ? tail.slice(-PARTIAL_TOKEN_TAIL_CHARS) : tail;
    scanned = 0;
    lineTruncated = true;
  };
  report({ ...state });
  const feed = (chunk: Buffer) => {
    const before = JSON.stringify(state);
    const text = chunk.toString("latin1");
    let cursor = 0;
    while (cursor < text.length) {
      const nl = text.indexOf("\n", cursor);
      if (nl === -1) {
        const piece = text.slice(cursor);
        // Feed large newline-free chunks in bounded slices so `line` never grows unboundedly.
        for (let offset = 0; offset < piece.length; offset += limit) {
          line += piece.slice(offset, offset + limit);
          scanned = pages(line, scanned);
          trimUnterminatedLine();
        }
        break;
      }
      const segment = text.slice(cursor, nl);
      cursor = nl + 1;
      if (!lineTruncated && line.length + segment.length <= limit) {
        const complete = line + segment;
        const run = RUN.exec(complete);
        const written = WRITTEN.exec(complete);
        if (run) {
          const rule = run[2]!.split(" ")[0]!;
          if (/^(?:pdf|xe|lua)?latex$/.test(rule)) {
            Object.assign(state, { step: "tex" as const, pass: Number(run[1]!), pages: 0 });
          } else {
            state.step = /^(?:xdvipdfmx|dvipdfmx?|dvips|ps2pdf)$/.test(rule)
              ? "pdf"
              : "bibliography";
          }
        } else if (written) {
          state.total = state.pages = Number(written[1]!);
        } else {
          pages(complete, scanned);
        }
      } else {
        for (let offset = 0; offset < segment.length; offset += limit) {
          line += segment.slice(offset, offset + limit);
          scanned = pages(line, scanned);
          trimUnterminatedLine();
        }
      }
      line = "";
      scanned = 0;
      lineTruncated = false;
    }
    if (JSON.stringify(state) !== before) report({ ...state });
  };
  return Object.assign(feed, {
    bufferedLength: () => line.length,
  });
}

export function writtenPages(logPath: string): number | null {
  try {
    const text = NodeFS.readFileSync(logPath, "latin1");
    const found = [...text.matchAll(/Output written on .*?\((\d+) pages?\b/g)].at(-1);
    return found ? Number(found[1]!) : null;
  } catch {
    return null;
  }
}
