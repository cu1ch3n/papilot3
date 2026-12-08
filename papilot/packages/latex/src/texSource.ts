// @effect-diagnostics nodeBuiltinImport:off -- Pure Node path manipulation in @papilot/latex.
import * as NodePath from "node:path";

function optionsEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "%") {
      const newline = text.indexOf("\n", i);
      if (newline < 0) return -1;
      i = newline;
    } else if (text[i] === "{") depth++;
    else if (text[i] === "}") depth--;
    else if (text[i] === "]" && depth === 0) return i + 1;
  }
  return -1;
}

/** Hide comments and literal examples while retaining source offsets and lines. */
export function structuralSource(text: string): string {
  const chars = text.split("");
  const hide = (start: number, end: number) => {
    for (let i = start; i < end; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  };
  for (let i = 0; i < text.length;) {
    if (text[i] === "%") {
      const end = text.indexOf("\n", i);
      hide(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (text[i] !== "\\") {
      i++;
      continue;
    }
    const command = /^\\([A-Za-z@]+|[^\r\n])/.exec(text.slice(i));
    if (!command) {
      i++;
      continue;
    }
    const cmdName = command[1]!;
    if (cmdName.length === 1 && !/[A-Za-z@]/.test(cmdName)) {
      hide(i, i + command[0].length);
      i += command[0].length;
      continue;
    }
    const environment =
      /^\\begin\s*\{(verbatim\*?|Verbatim\*?|BVerbatim\*?|LVerbatim\*?|lstlisting|minted|comment)\}/.exec(
        text.slice(i),
      );
    if (environment) {
      const envName = environment[1]!;
      const ending = new RegExp(`\\\\end\\s*\\{${envName.replace("*", "\\*")}\\}`, "g");
      ending.lastIndex = i + environment[0].length;
      const match = ending.exec(text);
      const end = match ? ending.lastIndex : text.length;
      hide(i, end);
      i = end;
      continue;
    }
    if (cmdName === "verb" || cmdName === "Verb" || cmdName === "lstinline") {
      let at = i + command[0].length;
      if (text[at] === "*") at++;
      if (cmdName !== "verb") {
        while (at < text.length && /\s/.test(text[at] ?? "")) at++;
        if (text[at] === "[") {
          const end = optionsEnd(text, at);
          if (end >= 0) at = end;
        }
        while (at < text.length && /\s/.test(text[at] ?? "")) at++;
      }
      const delimiter = text[at];
      if (delimiter && !/\s/.test(delimiter)) {
        const closing = cmdName === "lstinline" && delimiter === "{" ? "}" : delimiter;
        const close = text.indexOf(closing, at + 1);
        const newline = text.indexOf("\n", at + 1);
        const end =
          close >= 0 && (newline < 0 || close < newline)
            ? close + 1
            : newline < 0
              ? text.length
              : newline;
        hide(i, end);
        i = end;
        continue;
      }
    }
    i += command[0].length;
  }
  return chars.join("");
}

export const IMPORT_COMMAND = /\\import\s*\*?\s*\{(?<directory>[^{}]*)\}\s*\{(?<imported>[^{}]+)\}/;
const INPUT_COMMAND = new RegExp(
  String.raw`\\(?<command>input|include|subfile)\s*\{(?<file>[^}]+)\}|${IMPORT_COMMAND.source}`,
  "g",
);

export type ReadSource = (file: string) => string | null | undefined;

export interface SourceInput {
  readonly file: string;
  readonly importDirs: ReadonlyArray<string>;
}

export const sourceInputKey = (file: string, importDirs: ReadonlyArray<string>): string =>
  JSON.stringify([file, ...importDirs]);

export function resolveSourceInput(
  read: ReadSource,
  main: string,
  value: string,
  directory: string | undefined,
  importDirs: ReadonlyArray<string>,
): SourceInput | null {
  const trimmedValue = value.trim();
  const trimmedDir = directory?.trim();
  const invalid = (part: string) => /[\\#]/.test(part) || NodePath.posix.isAbsolute(part);
  if (!trimmedValue || invalid(trimmedValue) || (trimmedDir !== undefined && invalid(trimmedDir))) {
    return null;
  }
  const base = NodePath.posix.dirname(main);
  const locate = (dir: string): string | null => {
    const file = NodePath.posix.join(dir, trimmedValue);
    if (file === ".." || file.startsWith("../")) return null;
    return NodePath.posix.extname(file) ? file : `${file}.tex`;
  };
  if (trimmedDir !== undefined) {
    const dir = NodePath.posix.join(base, trimmedDir, ".");
    const file = locate(dir);
    return file
      ? { file, importDirs: [dir, ...importDirs.filter((previous) => previous !== dir)] }
      : null;
  }
  for (const dir of importDirs) {
    const file = locate(dir);
    if (file && read(file) != null) return { file, importDirs };
  }
  const file = locate(base);
  return file ? { file, importDirs } : null;
}

export function sourceInputs(
  source: string,
  main: string,
  read: ReadSource,
  importDirs: ReadonlyArray<string> = [],
): Array<SourceInput & { readonly line: number }> {
  const result: Array<SourceInput & { readonly line: number }> = [];
  for (const match of source.matchAll(INPUT_COMMAND)) {
    const groups = match.groups;
    if (!groups) continue;
    const input = groups.file ?? groups.imported;
    if (!input) continue;
    const target = resolveSourceInput(read, main, input, groups.directory, importDirs);
    if (!target) continue;
    result.push({
      ...target,
      line: source.slice(0, match.index).split("\n").length,
    });
  }
  return result;
}

export function bodyFiles(read: ReadSource, main: string): string[] {
  const files = new Set<string>();
  const seen = new Set<string>();
  const walk = (file: string, importDirs: ReadonlyArray<string> = []) => {
    const key = sourceInputKey(file, importDirs);
    if (seen.has(key)) return;
    seen.add(key);
    const text = read(file);
    if (text == null) return;
    let source = structuralSource(text);
    if (file === main) {
      const opening = /\\begin\s*\{document\}/.exec(source);
      if (!opening) return;
      source = source.slice(opening.index + opening[0].length);
      const ending = /\\end\s*\{document\}/.exec(source);
      if (ending) source = source.slice(0, ending.index);
    }
    files.add(file);
    for (const input of sourceInputs(source, main, read, importDirs)) {
      walk(input.file, input.importDirs);
    }
  };
  walk(main);
  return [...files].sort();
}

export interface ReadingOrder {
  readonly files: ReadonlySet<string>;
  readonly at: (file: string, line: number) => number | null;
  readonly broken: (from: number, to: number) => boolean;
}

const ONE_COLUMN =
  /\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*(?:article|report|book|memoir|scrartcl|scrreprt|scrbook|amsart|amsbook)\s*\}/;

export function readingOrder(read: ReadSource, main: string): ReadingOrder {
  const lines = new Map<string, Map<number, number>>();
  const unclear = new Map<string, Set<number>>();
  const repeated = new Set<string>();
  const seen = new Set<string>();
  const breaks: number[] = [];
  let position = 0;
  let chapters = true;
  let newpage = false;

  const walk = (file: string, importDirs: ReadonlyArray<string> = []) => {
    if (lines.has(file)) repeated.add(file);
    const key = sourceInputKey(file, importDirs);
    if (seen.has(key)) return;
    seen.add(key);
    const text = read(file);
    if (text == null) return;
    const source = structuralSource(text);
    let start = 0;
    let end = source.length;
    if (file === main) {
      const opening = /\\begin\s*\{document\}/.exec(source);
      if (!opening) return;
      const preamble = source.slice(0, opening.index);
      chapters = !/\\(?:titleclass|RedeclareSectionCommands?)(?![A-Za-z@])/.test(preamble);
      newpage = ONE_COLUMN.test(preamble) && !/twocolumn|multicol/.test(source);
      start = opening.index + opening[0].length;
      const ending = /\\end\s*\{document\}/.exec(source.slice(start));
      if (ending) end = start + ending.index;
    }
    const own = new Map<number, number>();
    const odd = new Set<number>();
    lines.set(file, own);
    unclear.set(file, odd);
    let line = 0;
    let offset = 0;
    let cursor = 0;
    const lineAt = (index: number) => {
      for (; offset < index; offset++) {
        if (source[offset] === "\n") line++;
      }
      return line;
    };
    const take = (last: number) => {
      for (; cursor <= last; cursor++) own.set(cursor, position++);
    };
    cursor = lineAt(start);
    const pageBreak = /\\(?<break>chapter|clearpage|cleardoublepage|newpage)(?![A-Za-z@])/;
    const pattern = new RegExp(`${INPUT_COMMAND.source}|${pageBreak.source}`, "g");
    pattern.lastIndex = start;
    for (
      let match = pattern.exec(source);
      match && match.index < end;
      match = pattern.exec(source)
    ) {
      const at = lineAt(match.index);
      take(at);
      const groups = match.groups!;
      const forced = groups.break;
      if (!forced) {
        odd.add(at);
        const targetName = groups.file ?? groups.imported;
        const child = targetName
          ? resolveSourceInput(read, main, targetName, groups.directory, importDirs)
          : null;
        const include = groups.command === "include";
        if (include) breaks.push(position++);
        if (child) walk(child.file, child.importDirs);
        if (include) breaks.push(position++);
      } else if (forced === "chapter" ? chapters : forced === "newpage" ? newpage : true) {
        breaks.push(own.get(at)!);
      }
    }
    take(lineAt(end));
  };

  walk(main);
  return {
    files: new Set(lines.keys()),
    at: (file, line) =>
      repeated.has(file) || unclear.get(file)?.has(line)
        ? null
        : (lines.get(file)?.get(line) ?? null),
    broken: (from, to) => breaks.some((at) => from < at && at < to),
  };
}
