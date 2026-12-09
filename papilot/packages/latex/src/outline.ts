// @effect-diagnostics nodeBuiltinImport:off -- Pure crypto hash in @papilot/latex outline.
import * as NodeCrypto from "node:crypto";
import type {
  LineSpan,
  OutlineHeading,
  OutlineHeadingKind,
  OutlineResult,
} from "@papilot/contracts";

import { resolveSourceInput, type ReadSource } from "./texSource.ts";

const LEVELS: Readonly<Record<string, number>> = {
  part: 0,
  chapter: 1,
  addchap: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
};

const COMMAND =
  /^\s*\\(part|chapter|addchap|section|subsection|subsubsection|input|include|subfile|import|appendix|mainmatter|frontmatter|backmatter)\b(\*)?/;

export const stripComments = (text: string): string => text.replace(/(?<!\\)%[^\n]*/g, "");

export function sourceLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function argument(text: string, position: number): [string | null, number] {
  while (position < text.length && /\s/.test(text[position] ?? "")) position++;
  if (text[position] === "[") {
    const end = text.indexOf("]", position);
    return end < 0 ? [null, position] : argument(text, end + 1);
  }
  if (text[position] !== "{") return [null, position];
  let depth = 1;
  const begin = ++position;
  for (; position < text.length; position++) {
    if (text[position] === "\\") {
      position++;
      continue;
    }
    if (text[position] === "{") depth++;
    else if (text[position] === "}" && --depth === 0) {
      return [text.slice(begin, position), position + 1];
    }
  }
  return [null, position];
}

export function plainTitle(value: string): string {
  return value
    .replace(/\\(?:linebreak|newline)\b(?:\[[^\]]*\])?/g, " ")
    .replace(/\\texorpdfstring\{([^{}]*)\}\{([^{}]*)\}/g, "$2")
    .replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])?\{([^{}]*)\}/g, "$1")
    .replace(/[{}]/g, "")
    .replaceAll("~", " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type Ranges = Record<string, Array<LineSpan>>;

export function compactRanges(points: Record<string, Set<number>>): Ranges {
  return Object.fromEntries(
    Object.entries(points).map(([file, lines]) => {
      const spans: Array<LineSpan> = [];
      for (const line of [...lines].sort((a, b) => a - b)) {
        const last = spans.at(-1);
        if (last && line <= last[1] + 1) {
          spans[spans.length - 1] = [last[0], line];
        } else {
          spans.push([line, line]);
        }
      }
      return [file, spans];
    }),
  );
}

export interface SectionRef {
  readonly id: string;
  readonly number: string;
  readonly title: string;
}

export function buildOutline(read: ReadSource, main: string): OutlineResult {
  interface Draft {
    readonly id: string;
    readonly title: string;
    readonly kind: OutlineHeadingKind;
    readonly level: number;
    readonly file: string;
    readonly line: number;
    readonly parent: string | null;
    readonly labels: string[];
    readonly points: Record<string, Set<number>>;
    readonly counters: number[] | null;
    readonly appendix: boolean;
  }

  const nodes: Draft[] = [];
  const stack: Draft[] = [];
  const warnings: string[] = [];
  const used = new Set<string>();
  const counters = [0, 0, 0, 0, 0];
  let appendix = false;
  let numbered = true;

  const record = (file: string, line: number, root: boolean) => {
    if (root && (!stack.length || stack.at(-1)!.file !== file)) return;
    for (const node of stack) {
      (node.points[file] ??= new Set()).add(line);
    }
  };

  const walk = (
    file: string,
    active: ReadonlyArray<string> = [],
    importDirs: ReadonlyArray<string> = [],
  ) => {
    if (active.includes(file)) {
      warnings.push(`Circular input: ${file}`);
      return;
    }
    const text = read(file);
    if (text == null) {
      warnings.push(`Input not found: ${file}`);
      return;
    }
    const root = file === main;
    const lines = sourceLines(stripComments(text));
    const first = lines.findIndex((line) => line.trim());
    const opening = first >= 0 ? lines[first]!.match(COMMAND) : null;
    const openingCmd = opening?.[1];
    const prefix = openingCmd && openingCmd in LEVELS ? first : 0;
    if (prefix && openingCmd) {
      while (stack.length && stack.at(-1)!.level >= LEVELS[openingCmd]!) {
        stack.pop();
      }
    }
    let inDocument = !root;
    let verbatim: string | null = null;
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      if (!inDocument) {
        inDocument = line.includes("\\begin{document}");
        i++;
        continue;
      }
      if (root && line.includes("\\end{document}")) break;
      const environment = line.match(
        /\\begin\{(verbatim\*?|Verbatim\*?|lstlisting|minted|comment)\}/,
      );
      if (environment) verbatim = environment[1]!;
      if (verbatim) {
        record(file, i + 1, root);
        if (line.includes(`\\end{${verbatim}}`)) verbatim = null;
        i++;
        continue;
      }
      const match = line.match(COMMAND);
      if (!match) {
        if (i >= prefix) record(file, i + 1, root);
        i++;
        continue;
      }
      const command = match[1]!;
      if (
        command === "mainmatter" ||
        command === "frontmatter" ||
        command === "backmatter" ||
        command === "appendix"
      ) {
        if (command === "appendix") {
          appendix = true;
          counters.fill(0, 1);
        } else {
          numbered = command === "mainmatter";
        }
        i++;
        continue;
      }
      const joined = lines.slice(i).join("\n");
      const start = match[0].length;
      const star =
        command === "import" && !match[2] ? /^\s*\*/.exec(joined.slice(start))?.[0] : undefined;
      const [firstArg, firstEnd] = argument(joined, start + (star?.length ?? 0));
      const [value, end] =
        command === "import" ? argument(joined, firstEnd) : ([firstArg, firstEnd] as const);
      if (firstArg === null || value === null) {
        warnings.push(`Could not parse ${file}:${i + 1}`);
        i++;
        continue;
      }
      const consumed = joined.slice(0, end).split("\n").length;
      if (
        command === "input" ||
        command === "include" ||
        command === "subfile" ||
        command === "import"
      ) {
        if (!root) record(file, i + 1, root);
        const child = resolveSourceInput(
          read,
          main,
          value,
          command === "import" ? firstArg : undefined,
          importDirs,
        );
        if (child) walk(child.file, [...active, file], child.importDirs);
        else warnings.push(`Dynamic input needs manual review: ${file}:${i + 1}`);
        i += consumed;
        continue;
      }
      const level = LEVELS[command]!;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      const rest = joined.slice(end).split("\n")[0] ?? "";
      const labels = [...rest.matchAll(/\\label\{([^}]+)\}/g)].map((m) => m[1]!);
      for (const following of lines.slice(i + consumed, i + consumed + 8)) {
        if (!following.trim()) continue;
        const found = following.match(/^\s*\\label\{([^}]+)\}\s*$/);
        if (!found) break;
        labels.push(found[1]!);
      }
      const label = labels.find((l) => !/^sec:\d/.test(l)) ?? labels[0];
      let id = label ? `label:${label}` : `${file}#${command}:${plainTitle(value)}`;
      if (used.has(id)) {
        id += `:${NodeCrypto.createHash("sha256").update(`${file}:${i}`).digest("hex").slice(0, 8)}`;
      }
      used.add(id);
      const isNumbered = command !== "addchap" && !match[2] && (numbered || level === 0);
      if (isNumbered) {
        counters[level] = (counters[level] ?? 0) + 1;
        if (level > 0) counters.fill(0, level + 1);
      }
      const kind: OutlineHeadingKind =
        command === "addchap" ? "chapter" : (command as OutlineHeadingKind);
      const node: Draft = {
        id,
        title: plainTitle(value),
        kind,
        level,
        file,
        line: i + 1,
        parent: stack.at(-1)?.id ?? null,
        labels,
        points: {},
        counters: isNumbered ? [...counters] : null,
        appendix,
      };
      nodes.push(node);
      stack.push(node);
      if (i === prefix) {
        for (let k = 0; k < prefix; k++) record(file, k + 1, root);
      }
      for (let k = 0; k < consumed; k++) record(file, i + k + 1, root);
      i += consumed;
    }
  };

  walk(main);
  const top = nodes.some((n) => n.kind === "chapter") ? 1 : 2;
  const headings: OutlineHeading[] = nodes.map(
    ({ counters: counts, appendix: isAppendix, points, ...node }) => {
      let number = "";
      if (counts && !(node.level > 0 && node.level < top)) {
        const topCount = counts[top] ?? 0;
        const first =
          isAppendix && topCount >= 1 && topCount <= 26
            ? String.fromCharCode(64 + topCount)
            : String(topCount);
        number =
          node.level === 0
            ? String(counts[0] ?? 0)
            : [first, ...counts.slice(top + 1, node.level + 1)].join(".");
      }
      const ranges = compactRanges(points);
      return { ...node, number, ranges, files: Object.keys(ranges).sort() };
    },
  );
  return {
    document: main,
    nodes: headings,
    warnings,
    signature: NodeCrypto.createHash("sha256")
      .update(JSON.stringify(headings))
      .digest("hex")
      .slice(0, 20),
  };
}

export function selectedRanges(
  nodes: ReadonlyArray<OutlineHeading>,
  ids: ReadonlyArray<string>,
): [Ranges, SectionRef[]] {
  const selected = nodes.filter((n) => ids.includes(n.id));
  if (selected.length !== new Set(ids).size) {
    throw new Error("The outline changed; select the sections again.");
  }
  const points: Record<string, Set<number>> = {};
  for (const node of selected) {
    for (const [file, spans] of Object.entries(node.ranges)) {
      for (const [a, b] of spans) {
        for (let i = a; i <= b; i++) {
          (points[file] ??= new Set()).add(i);
        }
      }
    }
  }
  return [compactRanges(points), selected.map(({ id, number, title }) => ({ id, number, title }))];
}

export function resolveSections(
  nodes: ReadonlyArray<OutlineHeading>,
  selectors: ReadonlyArray<string>,
): string[] {
  return [
    ...new Set(
      selectors.map((selector) => {
        const key = selector.trim();
        const label = key.startsWith("label:") ? key : `label:${key}`;
        let matches = nodes.filter((n) => n.id === key || n.number === key || n.id === label);
        if (!matches.length) {
          matches = nodes.filter((n) => n.title.toLocaleLowerCase() === key.toLocaleLowerCase());
        }
        if (matches.length !== 1) {
          throw new Error(
            `Section ${JSON.stringify(selector)} matches ${matches.length} headings. Use a section number, exact title, or label.`,
          );
        }
        return matches[0]!.id;
      }),
    ),
  ];
}

export function covers(spans: ReadonlyArray<LineSpan>, start: number, end: number): boolean {
  let reached = start - 1;
  for (const [a, b] of [...spans].sort((left, right) => left[0] - right[0])) {
    if (a > reached + 1) break;
    reached = Math.max(reached, b);
  }
  return reached >= end;
}

export function deepestNode(
  nodes: ReadonlyArray<OutlineHeading>,
  file: string,
  start: number,
  end: number,
): OutlineHeading | null {
  return (
    nodes
      .filter((n) => covers(n.ranges[file] ?? [], start, end))
      .sort((a, b) => b.level - a.level)[0] ?? null
  );
}
