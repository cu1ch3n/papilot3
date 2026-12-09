// @effect-diagnostics nodeBuiltinImport:off -- Pure Node TeX log parser in @papilot/latex.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { countProblems, type BuildProblem, type NormalizedRect } from "@papilot/contracts";

import {
  SynctexIndex,
  parseSynctexView,
  relativeInside,
  type SyncBox,
  type SynctexOptions,
  type ViewResult,
} from "./synctex.ts";
import { LOG_WRAP, unwrapLog } from "./texLog.ts";

export interface LogProblem extends Omit<BuildProblem, "file" | "page" | "rect"> {
  readonly input?: string;
  occurrence?: number;
  count?: number;
}

export interface StoredProblem extends BuildProblem {
  readonly source?: string;
  readonly occurrence?: number;
}

export { countProblems, parseSynctexView, unwrapLog };

export const OVERFULL_MIN_PT = 1;
export const LOCATE_LIMIT = 300;

const looksLikeFile = (name: string) =>
  /^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/])/.test(name) || /\.[A-Za-z][\w-]*$/.test(name);

const IGNORED = [
  /^There (?:were|was) (?:undefined|multiply)/,
  /^Rerun to get/,
  /Label\(s\) may have changed/,
  /^Please (?:\(re\))?run/i,
  /^Writing or overwriting file/,
  /^File [`'][^']+' already exists on the system/,
  /^Unused global option/,
];

const CONTEXT = /^(?:<[a-z*][a-z ]*>|l\.\d+) /;

export function parseLatexLog(
  text: string | Buffer,
  isFile?: (name: string) => boolean,
  opened?: Set<string>,
  encoding?: () => string,
): LogProblem[] {
  const checkFile = isFile ?? (() => true);
  const fileAt = (rest: string): [string, number] | null => {
    const quoted = /^"([^"]+)"/.exec(rest);
    if (quoted) return checkFile(quoted[1]!) ? [quoted[1]!, quoted[0].length] : null;
    const run = /^[^()[\]{}<>"]*/.exec(rest.slice(0, 512))![0];
    if (!run || /^\s/.test(run)) return null;
    const cuts = [run.length];
    for (let at = run.lastIndexOf(" "); at > 0; at = run.lastIndexOf(" ", at - 1)) cuts.push(at);
    for (const cut of cuts) {
      const name = run.slice(0, cut).trimEnd();
      if (name && looksLikeFile(name) && checkFile(name)) return [name, name.length];
    }
    return null;
  };

  const matchLogFile = isFile
    ? (line: string) => {
        let matched = 0;
        let unresolved = 0;
        const located = /^(.+?):(\d+): /.exec(line);
        if (located && looksLikeFile(located[1]!)) {
          if (checkFile(located[1]!)) matched++;
          else if (/[^\x00-\x7f]/.test(located[1]!)) unresolved++;
        }
        for (let j = line.indexOf("("); j >= 0; j = line.indexOf("(", j + 1)) {
          const rest = line.slice(j + 1);
          const found = fileAt(rest);
          if (found) {
            matched++;
            j += found[1];
            continue;
          }
          const raw = (
            /^"([^"]+)"/.exec(rest)?.[1] ??
            /^[^()[\]{}<>"]*/.exec(rest.slice(0, 512))?.[0] ??
            ""
          ).trimEnd();
          if (
            raw &&
            /[^\x00-\x7f]/.test(raw) &&
            (looksLikeFile(raw) || /\.[A-Za-z][\w-]*\b/.test(raw))
          ) {
            unresolved++;
          }
        }
        return { matched, unresolved };
      }
    : undefined;

  const lines = unwrapLog(text, {
    ...(encoding ? { encoding } : {}),
    ...(matchLogFile ? { match: matchLogFile } : {}),
  });
  const stack: Array<string | null> = [];
  const found: LogProblem[] = [];
  const seen = new Set<string>();
  const occurrences = new Map<string, number>();

  const current = (): string | undefined => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      if (entry) return entry;
    }
    return undefined;
  };

  const add = (problem: LogProblem) => {
    if (problem.kind === "reference" || problem.kind === "citation") {
      const key = JSON.stringify([problem.input, problem.line, problem.kind]);
      problem.occurrence = occurrences.get(key) || 0;
      occurrences.set(key, problem.occurrence + 1);
    }
    const id = JSON.stringify([
      problem.kind,
      problem.key,
      problem.input,
      problem.line,
      problem.end,
      problem.message,
    ]);
    if (!seen.has(id)) {
      seen.add(id);
      found.push(problem);
    }
  };

  const scan = (line: string) => {
    for (let j = 0; j < line.length; j++) {
      if (line[j] === ")") {
        stack.pop();
        continue;
      }
      if (line[j] !== "(") continue;
      const file = fileAt(line.slice(j + 1));
      if (file) {
        stack.push(file[0]);
        opened?.add(file[0]);
        j += file[1];
      } else {
        stack.push(null);
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const located = /^(.+?):(\d+): (.*)$/.exec(line);
    const errorFile =
      located && (located[1] === current() || looksLikeFile(located[1]!)) ? located : null;
    if (errorFile || line.startsWith("! ")) {
      let message = errorFile ? errorFile[3]! : line.slice(2);
      let last = line;
      let end = i + 1;
      for (; end < lines.length && end < i + 20; end++) {
        const next = lines[end]!;
        if (
          !next.trim() ||
          next.startsWith("! ") ||
          /^(?:See |Type |l\.\d+ |\s*\.\.\.|\s*<)/.test(next) ||
          /^(.+?):(\d+): /.test(next)
        ) {
          break;
        }
        message += (last.length >= LOG_WRAP ? "" : " ") + next;
        last = next;
      }
      let context = -1;
      for (let k = end; k < Math.min(lines.length, end + 12); k++) {
        if (/^l\.\d+ /.test(lines[k]!)) {
          context = k;
          break;
        }
      }
      message = message.replace(/\s+/g, " ").trim();
      if (!/==> Fatal error occurred|^Emergency stop/.test(message)) {
        const missing = /File [`']([^']+)' not found/.exec(message);
        const inputFile = errorFile ? errorFile[1]! : current();
        const lineNum = errorFile
          ? Number(errorFile[2]!)
          : context >= 0
            ? Number(/^l\.(\d+)/.exec(lines[context]!)![1]!)
            : undefined;
        add({
          kind: missing ? "missing-file" : "error",
          severity: "error",
          message,
          ...(missing?.[1] !== undefined ? { key: missing[1] } : {}),
          ...(inputFile !== undefined ? { input: inputFile } : {}),
          ...(lineNum !== undefined ? { line: lineNum } : {}),
        });
      }
      i = context >= 0 ? context : end - 1;
      continue;
    }

    if (CONTEXT.test(line)) continue;

    const warning =
      /^(LaTeX|Package|Class|Module)(?: (\S+))? Warning: (.*)$|^(pdfTeX) warning(?: \([^)]*\))?: (.*)$/i.exec(
        line,
      );
    if (warning) {
      const owner = warning[2] || "";
      const isLatex = warning[1] === "LaTeX";
      let message = (warning[3] ?? warning[5])!;
      let end = i + 1;
      for (; end < lines.length; end++) {
        const next = lines[end]!;
        const prefix = owner ? `(${owner})` : "";
        if (prefix && next.startsWith(prefix)) message += ` ${next.slice(prefix.length).trim()}`;
        else if (isLatex && !owner && /^\s{4,}\S/.test(next)) message += ` ${next.trim()}`;
        else break;
      }
      i = end - 1;
      message = message.replace(/\s+/g, " ").trim();
      if (owner === "Font" || IGNORED.some((pattern) => pattern.test(message))) continue;
      const inputLine = /on input line (\d+)/.exec(message);
      const at = inputLine ? Number(inputLine[1]!) : undefined;
      const reference = /^Reference [`']([^']+)' on page \S+ undefined/.exec(message);
      const citation = /Citation [`']([^']+)'(?: on page \S+)? undefined/.exec(message);
      const label = /^Label [`']([^']+)' multiply defined/.exec(message);
      const cur = current();
      if (reference) {
        add({
          kind: "reference",
          severity: "warning",
          message,
          key: reference[1]!,
          ...(cur !== undefined ? { input: cur } : {}),
          ...(at !== undefined ? { line: at } : {}),
        });
      } else if (citation) {
        add({
          kind: "citation",
          severity: "warning",
          message,
          key: citation[1]!,
          ...(cur !== undefined ? { input: cur } : {}),
          ...(at !== undefined ? { line: at } : {}),
        });
      } else if (label) {
        if (!label[1]!.includes("@")) {
          add({ kind: "label", severity: "warning", message, key: label[1]! });
        }
      } else {
        add({
          kind: "other",
          severity: "minor",
          message: `${owner && !isLatex ? `${owner}: ` : ""}${message}`,
          ...(cur !== undefined ? { input: cur } : {}),
          ...(at !== undefined ? { line: at } : {}),
        });
      }
      continue;
    }

    const box =
      /^(Overfull|Underfull) \\([hv])box \((?:badness \d+|([\d.]+)pt too (?:wide|high))\)(?: (?:in paragraph|in alignment|detected) at lines? (\d+)(?:--(\d+))?)?/.exec(
        line,
      );
    if (box) {
      const amount = Number(box[3]);
      if (box[1] === "Overfull" && amount >= OVERFULL_MIN_PT && box[4]) {
        const start = Number(box[4]);
        const stop = box[5] ? Number(box[5]) : start;
        const cur = current();
        add({
          kind: "overfull",
          severity: "minor",
          message: line.trim(),
          amount: Math.round(amount * 10) / 10,
          ...(cur !== undefined ? { input: cur } : {}),
          line: start,
          ...(stop > start ? { end: stop } : {}),
        });
      }
      while (i + 1 < lines.length && lines[i + 1]!.trim()) i++;
      continue;
    }

    const glyph = /^Missing character: There is no (.+?) in font (.+?)!/.exec(line);
    if (glyph) {
      const cur = current();
      add({
        kind: "glyph",
        severity: "warning",
        message: line.trim(),
        key: glyph[1]!,
        ...(cur !== undefined ? { input: cur } : {}),
      });
      continue;
    }
    scan(line);
  }

  const remarks = new Map<string, LogProblem>();
  return found.filter((problem) => {
    if (problem.kind !== "other") return true;
    const shape = problem.message
      .replace(/\{[^{}]*\}/g, "{}")
      .replace(/[`'][^`']*'/g, "''")
      .replace(/\d+/g, "#");
    const first = remarks.get(shape);
    if (!first) {
      remarks.set(shape, problem);
      return true;
    }
    first.count = (first.count || 1) + 1;
    return false;
  });
}

export function scrubLog(text: string, folder?: string, home = NodeOS.homedir()): string {
  let out = text;
  if (folder && folder.length > 1) out = out.split(folder).join("…");
  if (home && home.length > 1) out = out.split(home + NodePath.sep).join(`~${NodePath.sep}`);
  return out;
}

const stripLineComments = (line: string) => line.replace(/(^|[^\\])%.*$/, "$1");

const GENERATED = new Set([
  ".aux",
  ".bbl",
  ".toc",
  ".lof",
  ".lot",
  ".loa",
  ".out",
  ".ind",
  ".idx",
  ".gls",
  ".glo",
  ".nls",
  ".brf",
  ".nav",
  ".snm",
  ".vrb",
  ".bcf",
]);

export function collectProblems(
  log: string | Buffer,
  options: {
    readonly cwd: string;
    readonly root: string;
    readonly sourceDir: string;
    readonly outDir?: string;
    readonly encoding?: () => string;
  },
): StoredProblem[] {
  const { cwd, root, sourceDir, outDir = NodePath.join(cwd, "build"), encoding } = options;
  const resolve = (name: string) => NodePath.resolve(cwd, name);
  const known = new Map<string, boolean>();
  const opened = new Set<string>();
  const isFile = (name: string) => {
    let result = known.get(name);
    if (result === undefined) {
      try {
        result = NodeFS.statSync(resolve(name)).isFile();
      } catch {
        result = false;
      }
      known.set(name, result);
    }
    return result;
  };
  const parsed = parseLatexLog(log, isFile, opened, encoding);
  const resolvedRoot = NodePath.resolve(root);
  const resolvedCwd = NodePath.resolve(cwd);
  const prefixWithSourceDir = Boolean(sourceDir) && resolvedRoot === resolvedCwd;
  const display = (absolute: string): string | undefined => {
    const relative = relativeInside(root, absolute);
    if (!relative) return undefined;
    return prefixWithSourceDir ? NodePath.posix.join(sourceDir, relative) : relative;
  };
  const generated = (absolute: string): boolean => {
    const inside = NodePath.relative(outDir, absolute);
    return (
      (inside !== ".." &&
        !inside.startsWith(`..${NodePath.sep}`) &&
        !NodePath.isAbsolute(inside)) ||
      GENERATED.has(NodePath.extname(absolute)) ||
      absolute.endsWith(".run.xml")
    );
  };
  let sources: Array<{ readonly file: string; readonly lines: ReadonlyArray<string> }> | null =
    null;
  const output: StoredProblem[] = [];

  for (const { input, ...problem } of parsed) {
    if (problem.kind === "label" && problem.key) {
      sources ??= [...opened]
        .map(resolve)
        .filter((file) => file.endsWith(".tex") && display(file) !== undefined && !generated(file))
        .flatMap((file) => {
          try {
            return [{ file, lines: NodeFS.readFileSync(file, "utf8").split("\n") }];
          } catch {
            return [];
          }
        });
      const needle = `\\label{${problem.key}}`;
      const places: StoredProblem[] = [];
      for (const { file, lines } of sources) {
        const displayFile = display(file);
        lines.forEach((lineText, index) => {
          if (stripLineComments(lineText).includes(needle)) {
            places.push({
              ...problem,
              ...(displayFile !== undefined ? { file: displayFile } : {}),
              line: index + 1,
              source: file,
            });
          }
        });
      }
      output.push(...(places.length ? places : [problem]));
      continue;
    }
    const absolute = input ? resolve(input) : undefined;
    if (absolute && generated(absolute)) {
      const { line: _line, end: _end, ...rest } = problem;
      const message =
        problem.severity === "error"
          ? `${NodePath.basename(absolute)}${problem.line ? `:${problem.line}` : ""}: ${problem.message}`
          : problem.message;
      output.push({ ...rest, message });
      continue;
    }
    const file = absolute ? display(absolute) : undefined;
    if (file !== undefined && absolute !== undefined) {
      output.push({ ...problem, file, source: absolute });
    } else {
      const { line: _line, end: _end, ...rest } = problem;
      output.push(rest);
    }
  }
  return output;
}

/**
 * BibTeX or biber diagnostics from `<job>.blg`. Undefined-citation warnings are left out: the TeX
 * log already reports them.
 */
export function parseBibliographyLog(text: string): BuildProblem[] {
  const problems: BuildProblem[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const bibtexError = /^(.+?)---line (\d+) of file (.+?)\s*$/u.exec(line);
    if (bibtexError) {
      problems.push({
        kind: "error",
        severity: "error",
        message: bibtexError[1]!.trim(),
        file: bibtexError[3]!,
        line: Number(bibtexError[2]),
      });
      continue;
    }
    const bibtexWarning = /^Warning--(.+)$/u.exec(line)?.[1]?.trim();
    if (bibtexWarning) {
      if (!bibtexWarning.startsWith("I didn't find a database entry")) {
        problems.push({ kind: "other", severity: "warning", message: bibtexWarning });
      }
      continue;
    }
    const biber = /\b(ERROR|FATAL|WARN) - (.+)$/u.exec(line);
    if (biber) {
      const warning = biber[1] === "WARN";
      problems.push({
        kind: warning ? "other" : "error",
        severity: warning ? "warning" : "error",
        message: biber[2]!.trim(),
      });
    }
  }
  return problems;
}

export function placementOrder(
  problems: ReadonlyArray<Pick<BuildProblem, "severity">>,
  limit = LOCATE_LIMIT,
): Set<number> {
  const rank = { error: 0, warning: 1, minor: 2 } as const;
  return new Set(
    problems
      .map((_, index) => index)
      .sort((a, b) => rank[problems[a]!.severity] - rank[problems[b]!.severity] || a - b)
      .slice(0, limit),
  );
}

const toSyncBox = ([page, x, y, h, v, W, H]: ViewResult): SyncBox => ({
  page: page - 1,
  x,
  y,
  h,
  v,
  W,
  H,
});

export function syncViewFrom(index: SynctexIndex, file: string, line: number): SyncBox[] {
  return index
    .view(file, line)
    .map(toSyncBox)
    .filter(
      (box) =>
        [box.page, box.x, box.y, box.h, box.v, box.W, box.H].every(Number.isFinite) &&
        box.page >= 0,
    );
}

export function syncView(
  pdf: string,
  file: string,
  line: number,
  options?: SynctexOptions,
): SyncBox[] {
  const index = new SynctexIndex(pdf, options);
  try {
    return syncViewFrom(index, file, line);
  } catch {
    return [];
  } finally {
    index.close();
  }
}

export interface PageGeometry {
  readonly bounds: readonly [number, number, number, number];
  readonly width: number;
  readonly height: number;
  readonly search?: (needle: string) => ReadonlyArray<readonly [number, number, number, number]>;
}

function boxRect(
  boxes: ReadonlyArray<SyncBox>,
  page: number,
  text: Pick<PageGeometry, "bounds" | "height">,
) {
  const [x0, y0] = text.bounds;
  const onPage = boxes.filter((box) => box.page === page);
  const tidy = onPage.filter((box) => box.H > 0 && box.H < text.height * 0.4);
  const rect = tidy.length
    ? ([
        Math.min(...tidy.map((b) => b.h)),
        Math.min(...tidy.map((b) => b.v - b.H)),
        Math.max(...tidy.map((b) => b.h + b.W)),
        Math.max(...tidy.map((b) => b.v)),
      ] as const)
    : ([onPage[0]!.x - 6, onPage[0]!.y - 10, onPage[0]!.x + 6, onPage[0]!.y + 2] as const);
  return { onPage, rect: [rect[0] + x0, rect[1] + y0, rect[2] + x0, rect[3] + y0] as const };
}

export function pageFraction(
  rect: readonly [number, number, number, number],
  text: Pick<PageGeometry, "bounds" | "width" | "height">,
): NormalizedRect {
  const [x0, y0] = text.bounds;
  const unit = (value: number) => Math.min(1, Math.max(0, Math.round(value * 10000) / 10000));
  return [
    unit((rect[0] - x0) / text.width),
    unit((rect[1] - y0) / text.height),
    unit((rect[2] - x0) / text.width),
    unit((rect[3] - y0) / text.height),
  ];
}

export function placeLines(
  pdf: string,
  source: string,
  lines: ReadonlyArray<number>,
  near: number,
  openPage: (page: number) => PageGeometry | null,
  quote?: string,
  synctexOptions?: SynctexOptions,
): { readonly page: number; readonly rect: NormalizedRect } | null {
  const index = new SynctexIndex(pdf, synctexOptions);
  let boxes: SyncBox[];
  try {
    boxes = lines.flatMap((line) => syncViewFrom(index, source, line));
  } finally {
    index.close();
  }
  if (!boxes.length) return null;
  const pages = [...new Set(boxes.map((box) => box.page))].sort(
    (a, b) => Math.abs(a - near) - Math.abs(b - near) || a - b,
  );
  if (quote !== undefined && pages.length > 1) {
    if (!quote) return null;
    const matches = pages.flatMap((page) => {
      const text = openPage(page);
      return text
        ? (text.search?.(quote) ?? []).map((rect) => ({ page, rect: pageFraction(rect, text) }))
        : [];
    });
    return matches.length === 1 ? matches[0]! : null;
  }
  const page = pages[0]!;
  const text = openPage(page);
  if (!text) return null;
  return { page, rect: pageFraction(boxRect(boxes, page, text).rect, text) };
}

export function locateProblems(
  problems: ReadonlyArray<StoredProblem>,
  pdf: string,
  openPage: (page: number) => PageGeometry | null,
  limit = LOCATE_LIMIT,
  synctexOptions?: SynctexOptions,
): BuildProblem[] {
  const index = new SynctexIndex(pdf, synctexOptions);
  const views = new Map<string, SyncBox[]>();
  const view = (file: string, line: number) => {
    const id = `${line}:${file}`;
    if (!views.has(id)) views.set(id, syncViewFrom(index, file, line));
    return views.get(id)!;
  };
  const ordinal = new Map<StoredProblem, number>();
  const counted = new Map<string, number>();
  for (const problem of problems) {
    const id = JSON.stringify([problem.source, problem.line, problem.kind]);
    const seen = counted.get(id) || 0;
    ordinal.set(problem, problem.occurrence ?? seen);
    counted.set(id, (problem.occurrence ?? seen) + 1);
  }
  const place = (problem: StoredProblem): BuildProblem => {
    const { source, occurrence: _occurrence, ...shown } = problem;
    if (!source || !problem.line) return shown;
    const lines =
      problem.end && problem.end !== problem.line ? [problem.line, problem.end] : [problem.line];
    const boxes = lines.flatMap((line) => view(source, line));
    if (!boxes.length) return shown;
    const page = boxes[0]!.page;
    const text = openPage(page);
    if (!text) return shown;
    const [x0, y0] = text.bounds;
    const placed = boxRect(boxes, page, text);
    const onPage = placed.onPage;
    let rect: readonly [number, number, number, number] = placed.rect;
    if ((problem.kind === "reference" || problem.kind === "citation") && text.search) {
      const pairs = text.search("??");
      const inside = (
        mark: readonly [number, number, number, number],
        outer: readonly [number, number, number, number],
      ) =>
        mark[0] >= outer[0] - 0.5 &&
        mark[2] <= outer[2] + 0.5 &&
        mark[1] >= outer[1] - 0.5 &&
        mark[3] <= outer[3] + 0.5;
      const marks = (
        problem.kind === "reference"
          ? [...pairs]
          : [
              ...text.search("?").filter((mark) => !pairs.some((pair) => inside(mark, pair))),
              ...(problem.key ? text.search(problem.key) : []),
            ]
      )
        .filter((mark) => {
          const middle = (mark[1] + mark[3]) / 2;
          return onPage.some((box) => middle >= box.v - box.H + y0 - 3 && middle <= box.v + y0 + 3);
        })
        .sort((a, b) => (Math.abs(a[1] - b[1]) > 2 ? a[1] - b[1] : a[0] - b[0]));
      const gap = (mark: readonly [number, number, number, number]) =>
        Math.min(...onPage.map((box) => Math.abs(mark[0] - (box.x + x0))));
      const own = marks.filter((mark) => gap(mark) <= 6);
      let best = own[ordinal.get(problem) || 0];
      if (!best && marks.length) best = marks.reduce((a, b) => (gap(b) < gap(a) ? b : a));
      if (best) rect = [best[0] - 2, best[1] - 1, best[2] + 2, best[3] + 1];
    }
    return { ...shown, page, rect: pageFraction(rect, text) };
  };

  try {
    const output: BuildProblem[] = new Array(problems.length);
    const chosen = placementOrder(problems, limit);
    for (let indexPos = 0; indexPos < problems.length; indexPos++) {
      const item = problems[indexPos]!;
      if (!chosen.has(indexPos)) {
        const { source: _source, occurrence: _occurrence, ...shown } = item;
        output[indexPos] = shown;
        continue;
      }
      output[indexPos] = place(item);
    }
    return output;
  } finally {
    index.close();
  }
}

export function sortProblems(problems: ReadonlyArray<BuildProblem>): BuildProblem[] {
  const rank = { error: 0, warning: 1, minor: 2 } as const;
  return [...problems].sort(
    (a, b) =>
      rank[a.severity] - rank[b.severity] ||
      (a.page ?? Number.POSITIVE_INFINITY) - (b.page ?? Number.POSITIVE_INFINITY) ||
      (a.rect?.[1] ?? 0) - (b.rect?.[1] ?? 0) ||
      (a.file || "").localeCompare(b.file || "") ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}
