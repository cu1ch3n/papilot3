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

export function progressReader(
  report: (progress: RawBuildProgress) => void,
  total: number | null,
): (chunk: Buffer) => void {
  const state: RawBuildProgress = { step: "tex", pass: 0, pages: 0, total };
  let line = "";
  let scanned = 0;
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
  report({ ...state });
  return (chunk: Buffer) => {
    const before = JSON.stringify(state);
    const parts = (line + chunk.toString("latin1")).split("\n");
    line = parts.pop()!;
    for (const complete of parts) {
      const run = RUN.exec(complete);
      const written = WRITTEN.exec(complete);
      if (run) {
        const rule = run[2]!.split(" ")[0]!;
        if (/^(?:pdf|xe|lua)?latex$/.test(rule)) {
          Object.assign(state, { step: "tex" as const, pass: Number(run[1]!), pages: 0 });
        } else {
          state.step = /^(?:xdvipdfmx|dvipdfmx?|dvips|ps2pdf)$/.test(rule) ? "pdf" : "bibliography";
        }
      } else if (written) {
        state.total = state.pages = Number(written[1]!);
      } else {
        pages(complete, scanned);
      }
      scanned = 0;
    }
    scanned = pages(line, scanned);
    if (JSON.stringify(state) !== before) report({ ...state });
  };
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
