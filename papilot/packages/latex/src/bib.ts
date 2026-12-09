import * as NodePath from "node:path";

import type { LineSpan, OutlineHeading } from "@papilot/contracts";

import { deepestNode } from "./outline.ts";

export interface BibSource {
  file: string;
  lines: LineSpan;
}

type Macros = Map<string, { resolved: string; dependencies: BibSource[] }>;

export interface BibField {
  name: string;
  value: string;
  resolved: string;
  dependencies?: BibSource[];
}

export interface BibEntry {
  key: string;
  type: string;
  fields: BibField[];
  lines: [number, number];
  error?: string;
}

export interface BibFieldDiff {
  name: string;
  old: string | null;
  new: string | null;
  oldResolved?: string;
  resolved?: string;
}

export interface EntryChange {
  key: string;
  oldKey?: string;
  type: string;
  oldType?: string;
  status: "added" | "removed" | "modified";
  fields: BibFieldDiff[];
  lines: LineSpan;
  oldLines?: LineSpan;
  sources: BibSource[];
  oldSources?: BibSource[];
  error?: string;
}

export interface CitationOccurrence {
  key: string;
  file: string;
  line: number;
}

export interface CitingSentence {
  keys: string[];
  file: string;
  line: number;
  section: string | null;
  sentence: string;
}

export interface ProseSentence {
  file: string;
  line: number;
  section: string | null;
  sentence: string;
}

export interface BibDocument {
  read(file: string): string | null;
  main: string;
  outline: readonly OutlineHeading[];
}

const LETTERS: Record<string, string> = {
  ss: "ss",
  o: "o",
  O: "O",
  aa: "a",
  AA: "A",
  ae: "ae",
  AE: "AE",
  oe: "oe",
  OE: "OE",
  l: "l",
  L: "L",
  i: "i",
  j: "j",
};

const GREEK: Record<string, string> = Object.fromEntries(
  "alpha α beta β gamma γ delta δ epsilon ε varepsilon ε zeta ζ eta η theta θ vartheta θ iota ι kappa κ lambda λ mu μ nu ν xi ξ pi π rho ρ sigma σ tau τ upsilon υ phi φ varphi φ chi χ psi ψ omega ω Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Phi Φ Psi Ψ Omega Ω"
    .split(" ")
    .flatMap((word, index, all) => (index % 2 ? [] : [[word, all[index + 1] ?? ""]])),
);

export function plain(text: string): string {
  return text
    .replace(/<\/?(?:i|b|em|strong|sub|sup|scp|tt|span|mml:[a-z]+)\b[^>]*>/gi, "")
    .replace(/\\([A-Za-z]+)(?![A-Za-z])/g, (match, name: string) => GREEK[name] ?? match)
    .replace(/\\\\|\\[ ,;:!]/g, " ")
    .replace(
      /\\[`'^"~=.]\s*(?:\{\s*\\?([A-Za-z])\s*\}|\\?([A-Za-z]))/g,
      (_, braced: string | undefined, bare: string | undefined) => braced ?? bare ?? "",
    )
    .replace(
      /\\[uvHtcdbkr](?:\s*\{\s*\\?([A-Za-z])\s*\}|\s+\\?([A-Za-z]))/g,
      (_, braced: string | undefined, bare: string | undefined) => braced ?? bare ?? "",
    )
    .replace(
      /\\(ss|aa|AA|ae|AE|oe|OE|o|O|l|L|i|j)(?![A-Za-z])\s*/g,
      (_, c: string) => LETTERS[c] ?? c,
    )
    .replace(/\\([&%$#_{}])/g, "$1")
    .replace(/\\(LaTeX|TeX)(?![A-Za-z])/g, "$1")
    .replace(/\\[A-Za-z]+\*?\s*/g, "")
    .replace(/[{}$]/g, "")
    .replace(/~/g, " ")
    .replace(/-{2,3}/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

export const compact = (text: string): string => fold(plain(text)).replace(/[^\p{L}\p{N}]+/gu, "");

const MONTHS: Record<string, string> = {
  jan: "January",
  feb: "February",
  mar: "March",
  apr: "April",
  may: "May",
  jun: "June",
  jul: "July",
  aug: "August",
  sep: "September",
  oct: "October",
  nov: "November",
  dec: "December",
};

export const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

class Unreadable extends Error {}

const defaultMacros = (): Macros =>
  new Map(Object.entries(MONTHS).map(([name, resolved]) => [name, { resolved, dependencies: [] }]));

const uniqueSources = (sources: BibSource[]): BibSource[] => [
  ...new Map(
    sources.map((source) => [JSON.stringify([source.file, source.lines]), source]),
  ).values(),
];

function lines(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] ?? 0) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

export function parseBib(text: string, file = "", macros = defaultMacros()): BibEntry[] {
  const lineAt = lines(text);
  const entries: BibEntry[] = [];
  let at = 0;
  const space = () => {
    while (at < text.length && /\s/.test(text[at] ?? "")) at++;
  };
  const braced = (): string => {
    const start = at;
    let depth = 0;
    for (; at < text.length; at++) {
      if (text[at] === "{") depth++;
      else if (text[at] === "}" && --depth === 0) {
        at++;
        return text.slice(start + 1, at - 1);
      }
    }
    throw new Unreadable("A brace is not closed.");
  };
  const quoted = (): string => {
    const start = ++at;
    let depth = 0;
    for (; at < text.length; at++) {
      if (text[at] === "{") depth++;
      else if (text[at] === "}") depth--;
      else if (text[at] === '"' && depth === 0) {
        at++;
        return text.slice(start, at - 1);
      }
    }
    throw new Unreadable("A quotation mark is not closed.");
  };
  const name = (): string => {
    const match = /^[^\s=,{}()"#%]+/.exec(text.slice(at, at + 200));
    if (!match) return "";
    at += match[0].length;
    return match[0];
  };
  const value = (): Omit<BibField, "name"> => {
    const start = at;
    const parts: { text: string; resolved: string }[] = [];
    const dependencies: BibSource[] = [];
    for (;;) {
      space();
      const c = text[at];
      if (c === "{") {
        const inner = braced();
        parts.push({ text: inner, resolved: inner });
      } else if (c === '"') {
        const inner = quoted();
        parts.push({ text: inner, resolved: inner });
      } else {
        const word = name();
        if (!word) throw new Unreadable("A field has no value.");
        const macro = /^\d+$/.test(word) ? undefined : macros.get(word.toLowerCase());
        if (macro) dependencies.push(...macro.dependencies);
        parts.push({
          text: word,
          resolved: macro?.resolved ?? word,
        });
      }
      space();
      if (text[at] !== "#") break;
      at++;
    }
    return {
      value: collapse(parts.length === 1 ? (parts[0]?.text ?? "") : text.slice(start, at)),
      resolved: collapse(parts.map((p) => p.resolved).join("")),
      ...(dependencies.length ? { dependencies: uniqueSources(dependencies) } : {}),
    };
  };
  const fields = (close: string): BibField[] => {
    const result: BibField[] = [];
    for (;;) {
      space();
      if (text[at] === close) {
        at++;
        return result;
      }
      if (text[at] === ",") {
        at++;
        continue;
      }
      const field = name().toLowerCase();
      if (!field) {
        if (at >= text.length) throw new Unreadable("The entry is not closed.");
        throw new Unreadable(`Unexpected “${text[at]}” in the entry.`);
      }
      space();
      if (text[at] !== "=") {
        throw new Unreadable(`The field “${field}” has no “=”.`);
      }
      at++;
      result.push({ name: field, ...value() });
      space();
      if (text[at] !== "," && text[at] !== close) {
        throw new Unreadable(`A comma is missing after the field “${field}”.`);
      }
    }
  };

  for (;;) {
    const sign = text.indexOf("@", at);
    if (sign < 0) break;
    at = sign + 1;
    space();
    const type = /^[A-Za-z]+/.exec(text.slice(at, at + 40))?.[0].toLowerCase();
    if (!type) continue;
    at += type.length;
    space();
    const open = text[at];
    if (open !== "{" && open !== "(") continue;
    const close = open === "{" ? "}" : ")";
    if (type === "comment" || type === "preamble") {
      try {
        if (open === "{") braced();
        else at = Math.max(text.indexOf(")", at), at) + 1;
      } catch {
        at = text.length;
      }
      continue;
    }
    at++;
    if (type === "string") {
      try {
        for (const field of fields(close)) {
          macros.set(field.name, {
            resolved: field.resolved,
            dependencies: uniqueSources([
              { file, lines: [lineAt(sign), lineAt(at - 1)] },
              ...(field.dependencies ?? []),
            ]),
          });
        }
      } catch {
        // Broken macro leaves its uses unresolved.
      }
      continue;
    }
    space();
    const keyStart = at;
    while (at < text.length && !/[,\s]/.test(text[at] ?? "") && text[at] !== close) at++;
    const entry: BibEntry = {
      key: text.slice(keyStart, at),
      type,
      fields: [],
      lines: [lineAt(sign), lineAt(sign)],
    };
    try {
      entry.fields = fields(close);
      entry.lines[1] = lineAt(at - 1);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      entry.error = error.message;
      const next = /\n[ \t]*@/g;
      next.lastIndex = sign + 1;
      const found = next.exec(text);
      at = found ? found.index + 1 : text.length;
      entry.lines[1] = lineAt(Math.max(at - 1, sign));
    }
    entries.push(entry);
  }
  return entries;
}

const fieldMap = (entry: BibEntry) => new Map(entry.fields.map((f) => [f.name, f]));

function fieldChanges(old: BibEntry | null, next: BibEntry | null): BibFieldDiff[] {
  const before = old ? fieldMap(old) : new Map<string, BibField>();
  const after = next ? fieldMap(next) : new Map<string, BibField>();
  const names = [...after.keys(), ...[...before.keys()].filter((n) => !after.has(n))];
  return names.map((name): BibFieldDiff => {
    const a = before.get(name);
    const b = after.get(name);
    return {
      name,
      old: a?.value ?? null,
      new: b?.value ?? null,
      ...(a && a.resolved !== a.value ? { oldResolved: a.resolved } : {}),
      ...(b && b.resolved !== b.value ? { resolved: b.resolved } : {}),
    };
  });
}

const plainTitle = (entry: BibEntry) =>
  (fieldMap(entry).get("title")?.resolved ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const entrySources = (entry: BibEntry, file: string) =>
  uniqueSources([
    { file, lines: entry.lines },
    ...entry.fields.flatMap((f) => f.dependencies ?? []),
  ]);

function compareEntries(before: BibEntry[], after: BibEntry[], file: string): EntryChange[] {
  const unpaired = new Map<string, BibEntry[]>();
  for (const entry of before) {
    unpaired.set(entry.key, [...(unpaired.get(entry.key) ?? []), entry]);
  }
  const pairs: [BibEntry | null, BibEntry | null][] = [];
  for (const entry of after) {
    const old = unpaired.get(entry.key)?.shift() ?? null;
    pairs.push([old, entry]);
  }
  const removed = [...unpaired.values()].flat();
  for (const pair of pairs) {
    if (pair[0] || !pair[1]) continue;
    const title = plainTitle(pair[1]);
    const index = title
      ? removed.findIndex((old) => plainTitle(old) === title && old.type === pair[1]?.type)
      : -1;
    if (index >= 0) pair[0] = removed.splice(index, 1)[0] ?? null;
  }
  for (const old of removed) pairs.push([old, null]);
  const changes: EntryChange[] = [];
  for (const [old, next] of pairs) {
    const fields = fieldChanges(old, next);
    const entry = next ?? old;
    if (!entry) continue;
    if (
      old &&
      next &&
      old.key === next.key &&
      old.type === next.type &&
      old.error === next.error &&
      fields.every((f) => f.old === f.new && (f.oldResolved ?? f.old) === (f.resolved ?? f.new))
    ) {
      continue;
    }
    changes.push({
      key: entry.key,
      ...(old && next && old.key !== next.key ? { oldKey: old.key } : {}),
      type: entry.type,
      ...(old && next && old.type !== next.type ? { oldType: old.type } : {}),
      status: !old ? "added" : !next ? "removed" : "modified",
      fields,
      lines: entry.lines,
      ...(old && next ? { oldLines: old.lines } : {}),
      sources: entrySources(entry, file),
      ...(old && next ? { oldSources: entrySources(old, file) } : {}),
      ...(next?.error ? { error: next.error } : {}),
    });
  }
  return changes.sort(
    (a, b) =>
      (a.status === "removed" ? 1 : 0) - (b.status === "removed" ? 1 : 0) ||
      a.lines[0] - b.lines[0],
  );
}

export function entryChanges(oldText: string, newText: string): EntryChange[] {
  return compareEntries(parseBib(oldText), parseBib(newText), "");
}

export function entrySpans(text: string): Array<{ key: string; span: [number, number] }> {
  return parseBib(text).flatMap((entry) =>
    entrySources(entry, "").map(({ lines: span }) => ({
      key: entry.key,
      span: [span[0] - 1, span[1]] as [number, number],
    })),
  );
}

export function uncomment(text: string): string {
  return text.replace(
    /(^|[^\\])((?:\\\\)*)%[^\n]*/g,
    (match, before: string, slashes: string) =>
      before + slashes + " ".repeat(match.length - before.length - slashes.length),
  );
}

function texSource(text: string): string {
  const parts: string[] = [];
  const tokens = /\\([A-Za-z]+)\*?|\\[^A-Za-z]|%[^\n]*/g;
  const literal =
    /^(?:verbatim\*?|Verbatim\*?|BVerbatim|LVerbatim|SaveVerbatim|lstlisting|minted|comment)$/;
  let from = 0;
  for (let token; (token = tokens.exec(text));) {
    let end = tokens.lastIndex;
    const command = token[1];
    if (token[0].startsWith("%")) {
      // Whole comment consumed.
    } else if (command === "begin") {
      const env = /^\s*\{([^}]+)\}/.exec(text.slice(end));
      if (!env?.[1] || !literal.test(env[1])) continue;
      const close = new RegExp(String.raw`\\end\s*\{${env[1].replace("*", "\\*")}\}`, "g");
      close.lastIndex = end + env[0].length;
      const found = close.exec(text);
      end = found ? close.lastIndex : text.length;
    } else if (
      command === "verb" ||
      command === "Verb" ||
      command === "lstinline" ||
      command === "mintinline"
    ) {
      if (command !== "verb") end += /^\s*(?:\[[^\]]*\])?/.exec(text.slice(end))?.[0].length ?? 0;
      if (command === "mintinline") {
        const language = /^\s*\{[^}]*\}\s*/.exec(text.slice(end));
        if (!language) continue;
        end += language[0].length;
      }
      const delimiter = text[end];
      if (!delimiter || /\s/.test(delimiter)) continue;
      if (delimiter === "{" && (command === "lstinline" || command === "mintinline")) {
        let depth = 1;
        while (++end < text.length && depth) {
          if (text[end] === "{") depth++;
          else if (text[end] === "}") depth--;
        }
        end = Math.min(end, text.length);
      } else {
        const close = text.indexOf(delimiter, end + 1);
        const newline = text.indexOf("\n", end + 1);
        end =
          close >= 0 && (newline < 0 || close < newline)
            ? close + 1
            : newline >= 0
              ? newline
              : text.length;
      }
    } else if (token[0] !== "\\\\") {
      continue;
    }
    parts.push(
      text.slice(from, token.index),
      text.slice(token.index, end).replace(/[^\n\r]/g, " "),
    );
    from = end;
    tokens.lastIndex = end;
  }
  return parts.join("") + text.slice(from);
}

const CITE = /\\([A-Za-z]*[cC]ite[A-Za-z]*|nocite)\*?(?![A-Za-z])/g;
const NOT_CITES = new Set([
  "citestyle",
  "citesetup",
  "citeindextrue",
  "citeindexfalse",
  "citename",
]);

interface CiteCommand {
  name: string;
  start: number;
  end: number;
  keys: { key: string; at: number }[];
  notes: string[];
}

function citeCommands(source: string): CiteCommand[] {
  const found: CiteCommand[] = [];
  const options = /\s*(?:\([^)]*\)\s*)*((?:\[[^\]]*\]\s*)*)/y;
  const body = /\{([^{}]*)\}/y;
  for (const match of source.matchAll(CITE)) {
    const cmdName = match[1];
    if (!cmdName || NOT_CITES.has(cmdName)) continue;
    let at = match.index + match[0].length;
    const keys: { key: string; at: number }[] = [];
    const notes: string[] = [];
    const groups = cmdName.endsWith("cites") ? Infinity : 1;
    for (let taken = 0; taken < groups;) {
      options.lastIndex = at;
      const option = options.exec(source);
      if (!option) break;
      body.lastIndex = at + option[0].length;
      const group = body.exec(source);
      if (!group) break;
      for (const note of (option[1] ?? "").matchAll(/\[([^\]]*)\]/g)) {
        if (note[1] !== undefined) notes.push(note[1]);
      }
      for (const key of (group[1] ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k && !/[\\#\s]/.test(k))) {
        keys.push({ key, at: at + option[0].length });
      }
      at = body.lastIndex;
      taken++;
    }
    if (keys.length) found.push({ name: cmdName, start: match.index, end: at, keys, notes });
  }
  return found;
}

export function citations(text: string, file: string): CitationOccurrence[] {
  const source = texSource(text);
  const lineAt = lines(source);
  return citeCommands(source).flatMap((command) =>
    command.keys.map(({ key, at }) => ({ key, file, line: lineAt(at) })),
  );
}

const BLOCK =
  /\n[ \t]*\n|\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\]\s*)?\{[^{}]*\}|\\item\b(?:\s*\[[^\]]*\])?|\\(?:begin|end)\s*\{[^{}]*\}|\\caption\s*(?:\[[^\]]*\]\s*)?\{|(?<!\\)&/g;
const ABBREVIATION =
  /(?:^|[^A-Za-z])(?:e\.g|i\.e|et al|al|cf|vs|etc|viz|resp|approx|Fig|Figs|Sec|Secs|Eq|Eqs|Tab|Thm|Def|Lem|Prop|Cor|Ch|Chap|App|No|Nos|pp|vol|Dr|Prof|[A-Za-z])$/;
const MATH = /\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\\])+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g;
const PUNCTUATION = /[.!?](?=["'’”)\]}]*(?:\s|$|\\footnote\b))/g;
const TEXTUAL = /^(?:[cC]ite(?:t|alt|author|title|year|yearpar|date)|[tT]extcite)$/;

function layout(text: string, source: string) {
  const inside = (ranges: [number, number][], at: number): [number, number] | undefined => {
    let low = 0;
    let high = ranges.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const range = ranges[mid];
      if (!range) break;
      if (range[1] <= at) low = mid + 1;
      else if (range[0] > at) high = mid - 1;
      else return range;
    }
    return undefined;
  };
  const notes: [number, number][] = [];
  for (const match of source.matchAll(/\\footnote\s*(?:\[[^\]]*\]\s*)?\{/g)) {
    const open = match.index + match[0].length;
    const prev = notes.at(-1);
    if (prev && open < prev[1]) continue;
    let depth = 1;
    let at = open;
    for (; at < source.length && depth; at++) {
      depth += source[at] === "{" ? 1 : source[at] === "}" ? -1 : 0;
    }
    notes.push([open, depth ? source.length : at - 1]);
  }
  const math = [...source.matchAll(MATH)].map((m): [number, number] => [
    m.index,
    m.index + m[0].length,
  ]);
  const ends = (from: number, to: number, top: boolean) => {
    const found: number[] = [];
    PUNCTUATION.lastIndex = from;
    for (let match; (match = PUNCTUATION.exec(source)) && match.index < to;) {
      if (inside(math, match.index) || (top && inside(notes, match.index))) continue;
      if (
        match[0] === "." &&
        ABBREVIATION.test(source.slice(Math.max(from, match.index - 12), match.index))
      ) {
        continue;
      }
      found.push(match.index + 1);
    }
    return found;
  };
  const bounds = [...source.matchAll(BLOCK)]
    .map((m): [number, number] => [m.index, m.index + m[0].length])
    .concat(
      [...text.matchAll(/\\\\(?![A-Za-z])/g)].map((m): [number, number] => [m.index, m.index + 2]),
    )
    .filter(([at]) => !inside(notes, at) && !inside(math, at))
    .sort((a, b) => a[0] - b[0]);
  return {
    notes,
    bounds,
    ends: ends(0, source.length, true),
    endsIn: (from: number, to: number) => ends(from, to, false),
    note: (at: number) => inside(notes, at),
  };
}

type Layout = ReturnType<typeof layout>;

const opensSentence = (source: string, command: CiteCommand) =>
  TEXTUAL.test(command.name) || /^\s*[a-z'’]/.test(source.slice(command.end, command.end + 8));

function sentenceAround(
  source: string,
  map: Layout,
  command: CiteCommand,
  commands: CiteCommand[],
): readonly [number, number] {
  const { start, end } = command;
  const note = map.note(start);
  let blockStart = 0;
  let blockEnd = source.length;
  let ends: number[];
  if (note) {
    [blockStart, blockEnd] = note;
    ends = map.endsIn(blockStart, blockEnd);
  } else {
    for (const [at, after] of map.bounds) {
      if (after <= start) blockStart = after;
      else if (at >= end) {
        blockEnd = at;
        break;
      }
    }
    ends = map.ends.filter((at) => at > blockStart && at <= blockEnd);
  }
  const before = ends.filter((at) => at <= start);
  const after = ends.find((at) => at >= end);
  let from = before.at(-1) ?? blockStart;
  let to = after ?? blockEnd;
  if (
    before.length &&
    !opensSentence(source, command) &&
    !source.slice(from, start).trim().replace(/^~/, "")
  ) {
    to = Math.max(from, end);
    from = before.at(-2) ?? blockStart;
  }
  for (
    let next;
    (next = commands.find(
      (c) =>
        c.start >= from &&
        c.start < start &&
        !opensSentence(source, c) &&
        !source.slice(from, c.start).trim().replace(/^~/, ""),
    ));
  ) {
    from = next.end;
  }
  return [from, to] as const;
}

const FORMATTING = new Set([
  "emph",
  "textbf",
  "textit",
  "texttt",
  "textsc",
  "textsf",
  "textrm",
  "textup",
  "textsl",
  "textnormal",
  "textmd",
  "mathrm",
  "mathit",
  "mathbf",
  "mathsf",
  "mathtt",
  "mathcal",
  "mathbb",
  "mathfrak",
  "mathscr",
  "boldsymbol",
  "bm",
  "text",
  "mbox",
  "hbox",
  "makebox",
  "fbox",
  "underline",
  "uline",
  "sout",
  "ensuremath",
  "operatorname",
  "tiny",
  "scriptsize",
  "footnotesize",
  "small",
  "normalsize",
  "large",
  "Large",
  "LARGE",
  "huge",
  "Huge",
  "bfseries",
  "itshape",
  "ttfamily",
  "rmfamily",
  "sffamily",
  "scshape",
  "upshape",
  "mdseries",
  "noindent",
  "xspace",
  "quad",
  "qquad",
  "enspace",
  "thinspace",
  "nobreak",
  "relax",
  "left",
  "right",
  "big",
  "Big",
  "bigl",
  "bigr",
  "Bigl",
  "Bigr",
  "displaystyle",
  "textstyle",
  "protect",
  "null",
  "centering",
  "raggedright",
  "par",
  "toprule",
  "midrule",
  "bottomrule",
  "hline",
  "newline",
  "linebreak",
]);

const WORDS: Record<string, string> = {
  ldots: "…",
  dots: "…",
  cdots: "⋯",
  BibTeX: "BibTeX",
  eg: "e.g.",
  ie: "i.e.",
  etal: "et al.",
};

const SYMBOLS: Record<string, string> = Object.fromEntries(
  "forall ∀ exists ∃ to → rightarrow → Rightarrow ⇒ leftarrow ← Leftarrow ⇐ leftrightarrow ↔ mapsto ↦ leq ≤ le ≤ geq ≥ ge ≥ neq ≠ ne ≠ in ∈ notin ∉ subseteq ⊆ subset ⊂ supseteq ⊇ cup ∪ cap ∩ times × vdash ⊢ dashv ⊣ models ⊨ infty ∞ langle ⟨ rangle ⟩ wedge ∧ land ∧ vee ∨ lor ∨ neg ¬ lnot ¬ top ⊤ bot ⊥ equiv ≡ approx ≈ sim ∼ simeq ≃ cong ≅ circ ∘ oplus ⊕ otimes ⊗ emptyset ∅ varnothing ∅ ell ℓ partial ∂ sum ∑ prod ∏ int ∫ cdot ⋅ star ⋆ sqsubseteq ⊑ sqcup ⊔ sqcap ⊓ uparrow ↑ downarrow ↓ hookrightarrow ↪ leadsto ⇝ triangleq ≜"
    .split(" ")
    .flatMap((word, i, all) => (i % 2 ? [] : [[word, all[i + 1] ?? ""]])),
);

function prose(
  source: string,
  from: number,
  to: number,
  commands: CiteCommand[],
  map: Layout,
): string {
  const own = map.note(from);
  const cuts: { start: number; end: number; text: string }[] = [];
  for (const command of commands) {
    if (command.end <= from || command.start >= to) continue;
    const keys = [...new Set(command.keys.map((k) => k.key))].join(", ");
    const [pre, post] =
      command.notes.length > 1
        ? [command.notes[0] ?? "", command.notes[1] ?? ""]
        : ["", command.notes[0] ?? ""];
    cuts.push({
      start: command.start,
      end: command.end,
      text: `\u0000${pre.trim() ? `${pre.trim()} ` : ""}${keys}${post.trim() ? `, ${post.trim()}` : ""}\u0001`,
    });
  }
  for (const [open, close] of map.notes) {
    if (open > from && close < to && (!own || own[0] !== open)) {
      const command = source.lastIndexOf("\\footnote", open);
      cuts.push({ start: command, end: close + 1, text: "" });
    }
  }
  cuts.sort((a, b) => a.start - b.start);
  let text = "";
  let at = from;
  for (const cut of cuts) {
    if (cut.end <= at) continue;
    text += source.slice(at, Math.max(at, cut.start)) + cut.text;
    at = Math.max(at, cut.end);
  }
  text += source.slice(at, to);
  return plain(
    text
      .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, " [formula] ")
      .replace(/\\(?:ref|eqref|cref|Cref|autoref|pageref|nameref|vref)\*?\s*\{[^{}]*\}/g, "[ref]")
      .replace(
        /\\(?:raisebox|scalebox)\s*\{[^{}]*\}(?:\s*\[[^\]]*\])*|\\resizebox\*?\s*\{[^{}]*\}\s*\{[^{}]*\}|\\(?:makebox|framebox|parbox)\s*(?:\[[^\]]*\]\s*)*(?:\{[^{}]*\}(?=\s*\{))?|\\multicolumn\s*\{[^{}]*\}\s*\{[^{}]*\}|\\(?:cmidrule|cline)\s*(?:\([^)]*\))?\s*\{[^{}]*\}/g,
        "",
      )
      .replace(
        /\\(?:label|index|hypertarget|hspace|vspace|includegraphics|rule|phantom|hphantom|vphantom|setlength|addtolength)\*?\s*(?:\[[^\]]*\])?\s*(?:\{[^{}]*\}\s*){0,2}/g,
        "",
      )
      .replace(
        /\\([A-Za-z]{2,})\*?(?![A-Za-z])/g,
        (match, name: string) =>
          SYMBOLS[name] ?? WORDS[name] ?? (FORMATTING.has(name) ? "" : plain(match) ? match : name),
      ),
  )
    .replace(/[{}$]/g, "")
    .replace(/~/g, " ")
    .replace(/\u0000/g, "[")
    .replace(/\u0001/g, "]")
    .replace(/\s+([,.;:!?)])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function documentFiles(
  read: (file: string) => string | null,
  main: string,
): { files: string[]; bibs: string[] } {
  const base = NodePath.posix.dirname(main);
  const files: string[] = [];
  const bibs: string[] = [];
  const resolve = (name: string, dir = base, extension = ".tex"): string | null => {
    const trimmed = name.trim();
    if (!trimmed || /[\\#]/.test(trimmed)) return null;
    const file = NodePath.posix.normalize(NodePath.posix.join(dir, trimmed));
    if (file.startsWith("../") || NodePath.posix.isAbsolute(trimmed)) return null;
    return NodePath.posix.extname(file) ? file : file + extension;
  };
  const walk = (file: string) => {
    if (files.includes(file)) return;
    const text = read(file);
    if (text == null) return;
    files.push(file);
    const source = texSource(text);
    const here = NodePath.posix.dirname(file);
    for (const m of source.matchAll(
      /\\(?:input|include|subfile|InputIfFileExists)\s*\{([^}]+)\}|\\(sub)?(?:import|inputfrom|includefrom)\*?\s*\{([^}]*)\}\s*\{([^}]+)\}|\\bibliography\s*\{([^}]+)\}|\\add(?:bibresource|globalbib|sectionbib)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g,
    )) {
      if (m[5] || m[6]) {
        for (const name of m[5] ? m[5].split(",") : [m[6] ?? ""]) {
          const bib = resolve(name, base, ".bib");
          if (bib && !bibs.includes(bib)) bibs.push(bib);
        }
        continue;
      }
      const target = m[1]
        ? resolve(m[1])
        : resolve(m[4] ?? "", NodePath.posix.join(m[2] ? here : base, m[3] ?? ""));
      if (target) walk(target);
    }
  };
  walk(main);
  return { files, bibs };
}

export function bibliographyEntries(
  read: (file: string) => string | null,
  bibs: readonly string[],
): Map<string, BibEntry[]> {
  const macros = defaultMacros();
  return new Map(bibs.map((file) => [file, parseBib(read(file) ?? "", file, macros)]));
}

const sectionOf = (doc: BibDocument, file: string, line: number): string | null => {
  const node = deepestNode(doc.outline, file, line, line);
  return node ? `${node.number} ${node.title}`.trim() : null;
};

export function citingSentences(doc: BibDocument): CitingSentence[] {
  const { files } = documentFiles((f) => doc.read(f), doc.main);
  const found: CitingSentence[] = [];
  for (const file of files) {
    const text = doc.read(file);
    if (text == null) continue;
    const source = texSource(text);
    const lineAt = lines(source);
    const commands = citeCommands(source);
    const map = layout(text, source);
    const sentences = new Map<string, CitingSentence>();
    for (const command of commands) {
      const keys = [...new Set(command.keys.map((k) => k.key))].filter((key) => key !== "*");
      if (command.name === "nocite" || !keys.length) continue;
      const [from, to] = sentenceAround(source, map, command, commands);
      const known = sentences.get(`${from}:${to}`);
      if (known) {
        known.keys = [...new Set([...known.keys, ...keys])];
        continue;
      }
      const firstKey = command.keys[0];
      if (!firstKey) continue;
      const line = lineAt(firstKey.at);
      const sentence: CitingSentence = {
        keys,
        file,
        line,
        section: sectionOf(doc, file, line),
        sentence: prose(source, from, to, commands, map),
      };
      sentences.set(`${from}:${to}`, sentence);
      found.push(sentence);
    }
  }
  return found;
}

const NOT_PROSE =
  /\\begin\s*\{((?:tabular|tabularx|tabulary|longtable|array|mathpar|align|alignat|gather|multline|flalign|eqnarray|equation|displaymath|math|tikzpicture|verbatim|lstlisting|minted)\*?)\}/g;

export function uncitedSentences(doc: BibDocument): ProseSentence[] {
  const { files } = documentFiles((f) => doc.read(f), doc.main);
  const found: ProseSentence[] = [];
  for (const file of files) {
    const text = doc.read(file);
    if (text == null) continue;
    const source = texSource(text);
    const lineAt = lines(source);
    const commands = citeCommands(source);
    const map = layout(text, source);
    const body = file === doc.main ? Math.max(0, source.search(/\\begin\s*\{document\}/)) : 0;
    const skipped = [...source.matchAll(NOT_PROSE)].map((m): [number, number] => {
      const envName = m[1] ?? "";
      const close = new RegExp(String.raw`\\end\s*\{${envName.replace("*", "\\*")}\}`, "g");
      close.lastIndex = m.index + m[0].length;
      return [m.index, close.exec(source) ? close.lastIndex : source.length];
    });
    const notes = map.notes.map(([open, close]) => ({
      start: source.lastIndexOf("\\footnote", open),
      open,
      close,
      cites: commands.some((c) => c.start >= open && c.start < close),
    }));
    const cuts = [
      ...new Set([
        body,
        ...map.bounds.flatMap(([at, after]) => [at, after]),
        ...map.ends,
        ...notes.flatMap((n) => [n.start, n.open, n.close, ...map.endsIn(n.open, n.close)]),
        source.length,
      ]),
    ]
      .filter((at) => at >= body)
      .sort((a, b) => a - b);
    for (let index = 0; index + 1 < cuts.length; index++) {
      const from = cuts[index] ?? 0;
      const to = cuts[index + 1] ?? 0;
      if (
        map.bounds.some(([at, after]) => at === from && after === to) ||
        notes.some((n) => to === n.open) ||
        commands.some((c) => c.start < to && c.end > from)
      ) {
        continue;
      }
      if (
        skipped.some(([start, stop]) => from >= start && to <= stop) ||
        notes.some((n) => n.cites && to === n.start)
      ) {
        continue;
      }
      const sentence = prose(source, from, to, [], map);
      const words = sentence.split(/\s+/).filter((word) => /\p{L}{2,}/u.test(word)).length;
      if (words < 6 || (source.slice(from, to).match(/\\[A-Za-z@]+/g)?.length ?? 0) * 2 > words) {
        continue;
      }
      const slice = source.slice(from, to);
      const line = lineAt(from + (slice.length - slice.trimStart().length));
      found.push({ file, line, section: sectionOf(doc, file, line), sentence });
    }
  }
  return found;
}
