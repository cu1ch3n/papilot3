// @effect-diagnostics nodeBuiltinImport:off -- Pure Node filesystem helpers in @papilot/latex.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { LATEX_ENGINES, type LatexEngine, type RepositoryFile } from "@papilot/contracts";

import { canonicalInside } from "./synctex.ts";

const SKIP_DIRS = new Set([
  ".git",
  ".papilot",
  "__macosx",
  ".ds_store",
  "build",
  "out",
  "output",
  "node_modules",
  "__pycache__",
]);

const PREFERRED_ROOT_NAMES = [
  "main",
  "thesis",
  "paper",
  "manuscript",
  "document",
  "ms",
  "article",
  "report",
  "book",
];

const ENGINE_ALIASES: Readonly<Record<string, LatexEngine>> = {
  xetex: "xelatex",
  luatex: "lualatex",
  pdftex: "pdflatex",
  pdflatex: "pdflatex",
  xelatex: "xelatex",
  lualatex: "lualatex",
};

const PDF_MODE_ENGINES: Readonly<Record<string, LatexEngine>> = {
  "1": "pdflatex",
  "4": "lualatex",
  "5": "xelatex",
};

export function cleanRelativePath(raw: string): string {
  const slash = raw.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (slash === "" || slash === ".") return "";
  if (slash.startsWith("/") || /^[A-Za-z]:/u.test(slash) || slash.includes("\0")) {
    throw new Error(`Invalid relative path: ${raw}`);
  }
  const normalized = NodePath.posix.normalize(slash);
  if (normalized === "." || normalized === "") return "";
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Path escapes project root: ${raw}`);
  }
  return normalized;
}

export function withinDirectory(file: string, prefixes: ReadonlyArray<string>): boolean {
  const normalized = cleanRelativePath(file);
  return prefixes.some((prefix) => {
    const clean = cleanRelativePath(prefix);
    return clean === "" || normalized === clean || normalized.startsWith(`${clean}/`);
  });
}

export function hasUnicodeEngineHint(text: string): boolean {
  // Consume escaped characters first: \% is literal, while \\% starts a comment.
  const commands = text.replace(/(\\[\s\S])|%[^\r\n]*/g, "$1");
  return /\\(?:usepackage(?:\[[^\]]*\])?\{[^}]*\b(?:fontspec|xeCJK|unicode-math|polyglossia)\b|documentclass(?:\[[^\]]*\])?\{ctex)/.test(
    commands,
  );
}

function readSourceHead(filePath: string): string {
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(300_000);
    const bytesRead = NodeFS.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function resolveCanonicalFileInside(
  root: string,
  rawRelative: string,
): { readonly relative: string; readonly absolute: string; readonly realPath: string } | null {
  let clean: string;
  try {
    clean = cleanRelativePath(rawRelative);
  } catch {
    return null;
  }
  if (!clean) return null;
  const absolute = NodePath.resolve(root, ...clean.split("/"));
  const canonical = canonicalInside(root, absolute);
  if (!canonical) return null;
  try {
    if (!NodeFS.statSync(canonical.realPath).isFile()) return null;
  } catch {
    return null;
  }
  return { relative: canonical.relative, absolute, realPath: canonical.realPath };
}

export function existingTex(root: string, file: unknown): file is string {
  if (typeof file !== "string" || !/\.tex$/i.test(file)) return false;
  try {
    const clean = cleanRelativePath(file);
    if (!clean) return false;
    let current = root;
    for (const part of clean.split("/")) {
      current = NodePath.join(current, part);
      if (NodeFS.lstatSync(current).isSymbolicLink()) return false;
    }
    return resolveCanonicalFileInside(root, clean) !== null;
  } catch {
    return false;
  }
}

export function isRootDocument(root: string, file: unknown): file is string {
  if (!existingTex(root, file)) return false;
  const text = readSourceHead(NodePath.join(root, file)).replace(/(?<!\\)%[^\n]*/g, "");
  return /\\documentclass\b/.test(text) && /\\begin\s*\{document\}/.test(text);
}

export function texFiles(root: string): string[] {
  const files: string[] = [];
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(NodePath.join(root, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of entries) {
      const lower = item.name.toLowerCase();
      if (SKIP_DIRS.has(lower) || item.name.startsWith("._")) continue;
      if (item.isDirectory() && item.name.startsWith(".")) continue;
      const rel = NodePath.posix.join(folder, item.name);
      if (item.isDirectory()) folders.push(rel);
      else if (item.isFile() && /\.tex$/i.test(rel)) files.push(rel);
    }
  }
  return files.sort();
}

export function findLatexmkrc(root: string, docDir: string): string | null {
  const dirs = [...new Set([docDir, ""])];
  for (const dir of dirs) {
    for (const name of ["latexmkrc", ".latexmkrc"]) {
      const candidate = NodePath.posix.join(dir, name);
      const resolved = resolveCanonicalFileInside(root, candidate);
      if (resolved) {
        return resolved.relative;
      }
    }
  }
  return null;
}

export function detectMain(root: string): string {
  const topDirs = [
    "",
    ...NodeFS.readdirSync(root, { withFileTypes: true })
      .filter(
        (d) => d.isDirectory() && !d.name.startsWith(".") && !SKIP_DIRS.has(d.name.toLowerCase()),
      )
      .map((d) => d.name)
      .sort(),
  ];

  for (const directory of topDirs) {
    for (const rc of ["latexmkrc", ".latexmkrc"]) {
      const candidate = NodePath.posix.join(directory, rc);
      const resolvedRc = resolveCanonicalFileInside(root, candidate);
      if (resolvedRc) {
        const match = NodeFS.readFileSync(resolvedRc.realPath, "utf8").match(
          /@default_files\s*=\s*\(\s*['"]([^'"]+)['"]/,
        );
        if (match?.[1]) {
          const target = NodePath.posix.join(directory, match[1]);
          if (existingTex(root, target)) {
            return cleanRelativePath(target);
          }
        }
      }
    }
  }

  const found = topDirs
    .flatMap((directory) => {
      try {
        return NodeFS.readdirSync(NodePath.join(root, directory))
          .filter((name) => name.endsWith(".tex"))
          .map((name) => NodePath.posix.join(directory, name));
      } catch {
        return [];
      }
    })
    .filter((file) => {
      const resolved = resolveCanonicalFileInside(root, file);
      if (!resolved) return false;
      const text = readSourceHead(resolved.realPath);
      return /^[^%\n]*\\documentclass/m.test(text) && text.includes("\\begin{document}");
    });

  if (found.length === 1) return found[0]!;
  if (found.length === 0) {
    throw new Error("No root document found. Set a root .tex file for this paper.");
  }

  const rank = (file: string): readonly [number, number] => {
    const base = NodePath.posix.basename(file, ".tex").toLowerCase();
    const prefIndex = PREFERRED_ROOT_NAMES.indexOf(base);
    return [file.split("/").length, prefIndex >= 0 ? prefIndex : PREFERRED_ROOT_NAMES.length];
  };
  found.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra[0] - rb[0] || ra[1] - rb[1];
  });
  const firstRank = rank(found[0]!);
  const secondRank = rank(found[1]!);
  if (
    (firstRank[0] !== secondRank[0] || firstRank[1] !== secondRank[1]) &&
    firstRank[1] < PREFERRED_ROOT_NAMES.length
  ) {
    return found[0]!;
  }
  throw new Error(`Several root documents were found (${found.slice(0, 6).join(", ")}).`);
}

export function detectEngine(
  root: string,
  main: string,
  options?: { readonly explicitEngine?: LatexEngine; readonly ignoreLatexmkrc?: boolean },
): LatexEngine {
  if (options?.explicitEngine && LATEX_ENGINES.includes(options.explicitEngine)) {
    return options.explicitEngine;
  }
  const resolvedMain = resolveCanonicalFileInside(root, main);
  if (!resolvedMain) {
    return "pdflatex";
  }
  const text = readSourceHead(resolvedMain.realPath);
  const magic = text
    .split("\n")
    .slice(0, 40)
    .join("\n")
    .match(/^%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(\w+)/im)?.[1]
    ?.toLowerCase();
  if (magic && ENGINE_ALIASES[magic]) {
    return ENGINE_ALIASES[magic];
  }
  if (!options?.ignoreLatexmkrc) {
    const docDir = NodePath.posix.dirname(main) === "." ? "" : NodePath.posix.dirname(main);
    const rc = findLatexmkrc(root, docDir);
    if (rc) {
      const mode = NodeFS.readFileSync(NodePath.join(root, rc), "utf8").match(
        /^\s*\$pdf_mode\s*=\s*(\d)/m,
      )?.[1];
      if (mode && PDF_MODE_ENGINES[mode]) {
        return PDF_MODE_ENGINES[mode];
      }
    }
  }
  return hasUnicodeEngineHint(text) ? "xelatex" : "pdflatex";
}

export interface PaperInspection {
  readonly main: string | null;
  readonly engine: LatexEngine;
  readonly candidates: ReadonlyArray<string>;
  readonly latexmkrc: string | null;
  readonly sourceDir: string;
}

export function inspectPaper(
  root: string,
  options?: { readonly preferredMain?: string | null; readonly explicitEngine?: LatexEngine },
): PaperInspection {
  let main: string | null =
    options?.preferredMain && existingTex(root, options.preferredMain)
      ? cleanRelativePath(options.preferredMain)
      : null;

  if (!main) {
    try {
      const detected = detectMain(root);
      if (existingTex(root, detected)) main = detected;
    } catch {
      // Fall back to deeper search below.
    }
  }

  let candidates: string[] = main ? [main] : [];
  if (!main) {
    const allTex = texFiles(root);
    const roots = allTex.filter((file) => isRootDocument(root, file));
    if (roots.length === 1) {
      main = roots[0]!;
    }
    const rootSet = new Set(roots);
    candidates = [...roots, ...allTex.filter((file) => !rootSet.has(file))];
  } else {
    const allTex = texFiles(root);
    const extraRoots = allTex.filter((file) => file !== main && isRootDocument(root, file));
    candidates = [main, ...extraRoots];
  }

  const engine = main
    ? detectEngine(
        root,
        main,
        options?.explicitEngine !== undefined
          ? { explicitEngine: options.explicitEngine }
          : undefined,
      )
    : (options?.explicitEngine ?? "pdflatex");
  const docDir = main && NodePath.posix.dirname(main) !== "." ? NodePath.posix.dirname(main) : "";
  const latexmkrc = main ? findLatexmkrc(root, docDir) : null;

  return {
    main,
    engine,
    candidates,
    latexmkrc,
    sourceDir: docDir,
  };
}

export function listRepositoryDocuments(
  root: string,
  currentDocument?: string | null,
): ReadonlyArray<RepositoryFile> {
  const files: RepositoryFile[] = [];
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(NodePath.join(root, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of entries) {
      const lower = item.name.toLowerCase();
      if (SKIP_DIRS.has(lower) || item.name.startsWith("._")) continue;
      if (item.isDirectory() && item.name.startsWith(".")) continue;
      const rel = NodePath.posix.join(folder, item.name);
      if (item.isDirectory()) {
        folders.push(rel);
      } else if (item.isFile()) {
        const isRoot =
          /\.tex$/i.test(rel) && (rel === currentDocument || isRootDocument(root, rel));
        files.push(isRoot ? { path: rel, root: true } : { path: rel });
      }
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
