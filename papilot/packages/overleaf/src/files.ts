// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off extendsNativeError:off -- Pure filesystem helpers accept injected OverleafFileSystem with Node defaults.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { defaultPlatform, nodeFileSystem, type OverleafFileSystem } from "./types.ts";

export const TEMP_FILE_WRITE_FLAGS =
  NodeFS.constants.O_WRONLY |
  NodeFS.constants.O_CREAT |
  NodeFS.constants.O_EXCL |
  (NodeFS.constants.O_NOFOLLOW ?? 0);

const BUILD_OUTPUT =
  /\.(?:aux|log|out|toc|lof|lot|loa|lol|fls|fdb_latexmk|synctex|synctex\.gz|synctex\(busy\)|blg|bcf|run\.xml|nav|snm|vrb|xdv|dvi|ilg|ind|idx|glg|glo|gls|acn|acr|alg|ist|thm|brf|nlo|nls|xwm|maf|mtc\d*|ptc|upa|upb|bak)$/i;
const SYSTEM = new Set(["__macosx", "thumbs.db", "desktop.ini", "node_modules", "icon\r"]);
const SECRET = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?!.*\.pub$).*|.*\.(?:pem|p12|pfx|key))$/i;

/** Whether a path is never synchronized, in either direction. */
export function ignored(file: string) {
  return file
    .split("/")
    .some(
      (part) =>
        part.startsWith(".") ||
        SYSTEM.has(part.toLowerCase()) ||
        part.endsWith("~") ||
        /^#.*#$/.test(part) ||
        /\.(?:swp|swo|tmp)$/i.test(part) ||
        /^_minted/i.test(part),
    );
}

export interface LocalOnlyOptions {
  /** Configured compile root `.tex` paths (e.g. `["main.tex"]` or `["paper/main.tex"]`). */
  compileRoots?: ReadonlySet<string> | readonly string[] | undefined;
  /** When true, compile-root `.bbl` files sync normally instead of staying local-only. */
  uploadBbl?: boolean | undefined;
}

/** Whether a local file stays local unless Overleaf already has it. */
export function localOnly(
  file: string,
  exists: (sibling: string) => boolean,
  options?: LocalOnlyOptions,
) {
  const name = NodePath.posix.basename(file);
  if (BUILD_OUTPUT.test(name) || SECRET.test(name)) return true;
  const output = /^(.*)\.(pdf|bbl)$/i.exec(file);
  if (!output) return false;
  const ext = output[2]!.toLowerCase();
  if (ext === "bbl" && options?.uploadBbl) return false;
  const sourceTex = `${output[1]!}.tex`;
  if (options?.compileRoots !== undefined) {
    const lowerSource = sourceTex.toLowerCase();
    if (options.compileRoots instanceof Set) {
      return options.compileRoots.has(lowerSource) && exists(sourceTex);
    }
    for (const root of options.compileRoots) {
      if (root.toLowerCase() === lowerSource) return exists(sourceTex);
    }
    return false;
  }
  return exists(sourceTex);
}

/** A name Overleaf may hold but this computer cannot. */
export function unsafeName(file: string, windows = defaultPlatform() === "win32") {
  return file
    .split("/")
    .some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[\\\0]/.test(part) ||
        (windows &&
          (/[<>:"|?*\x00-\x1f]/.test(part) ||
            /[. ]$/.test(part) ||
            /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))),
    );
}

/** Git's blob hash, which Overleaf also uses for its files. */
export const blobHash = (data: Buffer | string) => {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  return NodeCrypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
};

export interface LocalFile {
  size: number;
  mtimeMs: number;
}

/** Whether the paper folder is present so an unmounted disk never reads as empty. */
export function present(root: string, fs: OverleafFileSystem = nodeFileSystem) {
  try {
    return fs.lstatSync(root).isDirectory();
  } catch {
    return false;
  }
}

export function sameFile(a: string, b: string, fs: OverleafFileSystem = nodeFileSystem) {
  try {
    const x = fs.statSync(a);
    const y = fs.statSync(b);
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

const deviceCaseSensitivityCache = new WeakMap<OverleafFileSystem, Map<number, boolean>>();

/**
 * Detects whether the filesystem holding `dir` treats paths case-insensitively.
 * Always probes with a fresh `O_CREAT | O_EXCL | O_NOFOLLOW` temp file (never inspects existing
 * directory entries such as dangling symlinks), caches per device ID, and fails safe to `true`
 * (case-insensitive) when undetermined so case-only renames never trigger remote deletes.
 */
export function isCaseInsensitive(dir: string, fs: OverleafFileSystem = nodeFileSystem): boolean {
  if (fs.caseInsensitive !== undefined) return fs.caseInsensitive;
  let dev: number;
  try {
    dev = fs.statSync(dir).dev;
  } catch {
    return true;
  }
  let perDev = deviceCaseSensitivityCache.get(fs);
  if (!perDev) {
    perDev = new Map<number, boolean>();
    deviceCaseSensitivityCache.set(fs, perDev);
  }
  const cached = perDev.get(dev);
  if (cached !== undefined) return cached;

  const probeName = `.papilot-case-${NodeCrypto.randomUUID()}-a`;
  const probeLower = NodePath.join(dir, probeName);
  const probeUpper = NodePath.join(dir, `${probeName.slice(0, -1)}A`);
  let created = false;
  try {
    fs.writeFileSync(probeLower, "", { mode: 0o600, flag: TEMP_FILE_WRITE_FLAGS });
    created = true;
    const result = sameFile(probeLower, probeUpper, fs);
    perDev.set(dev, result);
    return result;
  } catch {
    return true;
  } finally {
    if (created) {
      try {
        fs.rmSync(probeLower, { force: true });
      } catch {
        // Best-effort cleanup of our own probe file.
      }
    }
  }
}

/** Every synchronizable file of the folder and its symbolic links. */
export function scan(root: string, fs: OverleafFileSystem = nodeFileSystem) {
  const files = new Map<string, LocalFile>();
  const links = new Set<string>();
  const folders = [""];
  while (folders.length) {
    const folder = folders.pop()!;
    // Abort on unreadable directories so missing entries never delete files on Overleaf.
    const directory = folder ? inside(root, folder, fs) : root;
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("Invalid file path.");
    const entries = fs.readdirWithFileTypesSync(directory);
    for (const entry of entries) {
      const file = folder ? `${folder}/${entry.name}` : entry.name;
      if (ignored(file)) continue;
      if (entry.isSymbolicLink()) links.add(file);
      else if (entry.isDirectory()) folders.push(file);
      else if (entry.isFile()) {
        const value = stat(root, file, fs);
        if (value) files.set(file, value);
      }
    }
  }
  return Object.assign(files, { links });
}

export interface LinkIndex {
  readonly entries: ReadonlySet<string>;
  readonly caseInsensitive: boolean;
}

/** Pre-builds an O(1) symlink lookup index once per scan/poll. */
export function buildLinkIndex(links: Iterable<string>, caseInsensitive = false): LinkIndex {
  const entries = new Set<string>();
  for (const item of links) entries.add(caseInsensitive ? item.toLowerCase() : item);
  return { entries, caseInsensitive };
}

/** Whether a path is, or lies under, one of the folder's symbolic links. */
export function linked(links: Set<string> | LinkIndex, file: string, caseInsensitive = false) {
  const index =
    links instanceof Set
      ? links.size
        ? buildLinkIndex(links, caseInsensitive)
        : null
      : links.entries.size
        ? links
        : null;
  if (!index) return false;
  const parts = file.split("/");
  let prefix = "";
  for (let i = 0; i < parts.length; i++) {
    prefix = i === 0 ? parts[0]! : `${prefix}/${parts[i]!}`;
    const probe = index.caseInsensitive ? prefix.toLowerCase() : prefix;
    if (index.entries.has(probe)) return true;
  }
  return false;
}

// Rejects paths escaping `root` or traversing symlinks so remote names stay contained.
function inside(root: string, file: string, fs: OverleafFileSystem) {
  const target = NodePath.resolve(root, file);
  const windows = (fs.platform ?? defaultPlatform()) === "win32";
  if (unsafeName(file, windows) || !target.startsWith(NodePath.resolve(root) + NodePath.sep)) {
    throw new Error("Invalid file path.");
  }
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Invalid file path.");
  for (
    let at = NodePath.dirname(target);
    at.length > NodePath.resolve(root).length;
    at = NodePath.dirname(at)
  ) {
    try {
      if (fs.lstatSync(at).isSymbolicLink()) throw new Error("Invalid file path.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return target;
}

export function stat(
  root: string,
  file: string,
  fs: OverleafFileSystem = nodeFileSystem,
): LocalFile | null {
  try {
    const value = fs.lstatSync(inside(root, file, fs));
    if (value.isSymbolicLink()) throw new Error("Invalid file path.");
    return value.isFile() ? { size: value.size, mtimeMs: value.mtimeMs } : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function read(root: string, file: string, fs: OverleafFileSystem = nodeFileSystem) {
  try {
    const target = inside(root, file, fs);
    if (!fs.lstatSync(target).isFile()) throw new Error("Invalid file path.");
    return fs.readFileSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** UTF-8 text, or null for bytes that are not. */
export function decode(data: Buffer) {
  const text = data.toString("utf8");
  return text.includes("\uFFFD") && !Buffer.from(text).equals(data)
    ? null
    : text.replace(/^\uFEFF/, "");
}

// Verifies both lexical symlink-free components and canonical realpath containment.
function verifyParentInside(root: string, file: string, fs: OverleafFileSystem) {
  const target = inside(root, file, fs);
  const realRoot = fs.realpathSync(root);
  const realParent = fs.realpathSync(NodePath.dirname(target));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + NodePath.sep)) {
    throw new Error("Invalid file path.");
  }
  return realParent;
}

/** Writes a file atomically via a temp sibling so readers never see partial bytes. */
export function write(
  root: string,
  file: string,
  data: Buffer | string,
  fs: OverleafFileSystem = nodeFileSystem,
) {
  const target = inside(root, file, fs);
  fs.mkdirSync(NodePath.dirname(target), { recursive: true });
  const verifiedParent = verifyParentInside(root, file, fs);
  const baseName = NodePath.basename(target);
  const anchoredTarget = NodePath.join(verifiedParent, baseName);
  let mode: number | undefined;
  try {
    const existing = fs.lstatSync(anchoredTarget);
    if (!existing.isFile()) throw new Error("Invalid file path.");
    mode = existing.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = NodePath.join(
    verifiedParent,
    `.${baseName}.${NodeCrypto.randomUUID().slice(0, 8)}.papilot`,
  );
  let tempOwned = false;
  let tempIdentity: { dev: number; ino: number } | undefined;
  try {
    if (verifyParentInside(root, file, fs) !== verifiedParent) {
      throw new Error("Invalid file path.");
    }
    // Own cleanup before writing so partial writes (e.g. ENOSPC) still remove the temp file.
    tempOwned = true;
    try {
      fs.writeFileSync(temporary, data, {
        mode: mode ?? 0o644,
        flag: TEMP_FILE_WRITE_FLAGS,
        onStat: (st) => {
          tempIdentity = { dev: st.dev, ino: st.ino };
        },
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ELOOP") tempOwned = false;
      throw error;
    }
    if (verifyParentInside(root, file, fs) !== verifiedParent) {
      throw new Error("Invalid file path.");
    }
    const tempStat = fs.lstatSync(temporary);
    if (!tempStat.isFile()) throw new Error("Invalid file path.");
    if (tempIdentity) {
      if (tempStat.dev !== tempIdentity.dev || tempStat.ino !== tempIdentity.ino) {
        throw new Error("Invalid file path.");
      }
    } else {
      tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };
    }
    try {
      if (!fs.lstatSync(anchoredTarget).isFile()) throw new Error("Invalid file path.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    fs.renameSync(temporary, anchoredTarget);
    tempOwned = false;
    // Post-rename containment check: remove only if lstat confirms the redirected path is our inode.
    const realRoot = fs.realpathSync(root);
    const realFinal = fs.realpathSync(anchoredTarget);
    if (realFinal === realRoot || !realFinal.startsWith(realRoot + NodePath.sep)) {
      try {
        const finalStat = fs.lstatSync(realFinal);
        if (
          finalStat.isFile() &&
          finalStat.dev === tempIdentity.dev &&
          finalStat.ino === tempIdentity.ino
        ) {
          fs.rmSync(realFinal, { force: true });
        }
      } catch {
        // Leave unrelated or inaccessible paths untouched and fail closed.
      }
      throw new Error("Invalid file path.");
    }
  } finally {
    if (tempOwned) {
      try {
        if (verifyParentInside(root, file, fs) === verifiedParent) {
          const statTemp = fs.lstatSync(temporary);
          if (
            !statTemp.isSymbolicLink() &&
            (!tempIdentity ||
              (statTemp.dev === tempIdentity.dev && statTemp.ino === tempIdentity.ino))
          ) {
            fs.rmSync(temporary, { force: true });
          }
        }
      } catch {
        // Temp file absent or parent was replaced; do not follow symlinks.
      }
    }
  }
}

export function remove(root: string, file: string, fs: OverleafFileSystem = nodeFileSystem) {
  const target = inside(root, file, fs);
  try {
    if (!fs.lstatSync(target).isFile()) return;
  } catch {
    return;
  }
  fs.rmSync(target, { force: true });
  for (
    let folder = NodePath.posix.dirname(file);
    folder !== ".";
    folder = NodePath.posix.dirname(folder)
  ) {
    try {
      fs.rmdirSync(NodePath.join(root, folder));
    } catch {
      break;
    }
  }
}

export class DestinationExistsError extends Error {
  constructor(path: string) {
    super(`Destination already exists: ${path}`);
    this.name = "DestinationExistsError";
  }
}

/**
 * Moves a local regular file without overwriting an existing destination file.
 * Uses atomic hardlink + unlink when available, throwing `DestinationExistsError` on collision.
 */
export function moveNoClobber(
  root: string,
  from: string,
  to: string,
  fs: OverleafFileSystem = nodeFileSystem,
) {
  if (from.toLowerCase() === to.toLowerCase()) {
    move(root, from, to, fs);
    return;
  }
  const source = inside(root, from, fs);
  const sourceStat = fs.lstatSync(source);
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error("Invalid file path.");
  }
  const target = inside(root, to, fs);
  fs.mkdirSync(NodePath.dirname(target), { recursive: true });
  verifyParentInside(root, to, fs);

  if (fs.linkSync) {
    try {
      fs.linkSync(source, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw new DestinationExistsError(to);
      if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") {
        throw error;
      }
      // Fallback when hardlinks are unsupported on this mount: re-check immediately before rename.
      try {
        fs.lstatSync(target);
        throw new DestinationExistsError(to);
      } catch (statError) {
        if (statError instanceof DestinationExistsError) throw statError;
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
      }
      fs.renameSync(source, target);
      return;
    }
    fs.rmSync(source, { force: true });
  } else {
    try {
      fs.lstatSync(target);
      throw new DestinationExistsError(to);
    } catch (statError) {
      if (statError instanceof DestinationExistsError) throw statError;
      if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
    }
    fs.renameSync(source, target);
  }
  for (
    let folder = NodePath.posix.dirname(from);
    folder !== ".";
    folder = NodePath.posix.dirname(folder)
  ) {
    try {
      fs.rmdirSync(NodePath.join(root, folder));
    } catch {
      break;
    }
  }
}

export function move(
  root: string,
  from: string,
  to: string,
  fs: OverleafFileSystem = nodeFileSystem,
) {
  const source = inside(root, from, fs);
  if (fs.lstatSync(source).isSymbolicLink()) throw new Error("Invalid file path.");
  const target = inside(root, to, fs);
  // Case-only renames go through a temporary name on case-insensitive disks.
  if (from.toLowerCase() === to.toLowerCase()) {
    const fromParts = from.split("/");
    const toParts = to.split("/");
    const diffIndex = fromParts.findIndex((part, index) => part !== toParts[index]);
    if (diffIndex >= 0 && diffIndex < fromParts.length - 1) {
      const commonRel = fromParts.slice(0, diffIndex).join("/");
      const commonDir = commonRel ? inside(root, commonRel, fs) : root;
      const step = NodePath.join(
        commonDir,
        `.${NodePath.basename(source)}.${NodeCrypto.randomUUID().slice(0, 8)}.papilot`,
      );
      fs.renameSync(source, step);
      for (
        let folder = NodePath.posix.dirname(from);
        folder !== "." && folder !== commonRel;
        folder = NodePath.posix.dirname(folder)
      ) {
        try {
          fs.rmdirSync(NodePath.join(root, folder));
        } catch {
          break;
        }
      }
      fs.mkdirSync(NodePath.dirname(target), { recursive: true });
      verifyParentInside(root, to, fs);
      fs.renameSync(step, target);
      return;
    }
    fs.mkdirSync(NodePath.dirname(target), { recursive: true });
    verifyParentInside(root, to, fs);
    const step = `${source}.${NodeCrypto.randomUUID().slice(0, 8)}.papilot`;
    fs.renameSync(source, step);
    fs.renameSync(step, target);
  } else {
    fs.mkdirSync(NodePath.dirname(target), { recursive: true });
    verifyParentInside(root, to, fs);
    fs.renameSync(source, target);
  }
  for (
    let folder = NodePath.posix.dirname(from);
    folder !== ".";
    folder = NodePath.posix.dirname(folder)
  ) {
    try {
      fs.rmdirSync(NodePath.join(root, folder));
    } catch {
      break;
    }
  }
}

/** The line ending most of a text file uses, kept when Overleaf's edits are written. */
export const lineEnding = (text: string) => {
  const crlf = text.match(/\r\n/g)?.length || 0;
  return crlf && crlf * 2 >= (text.match(/\n/g)?.length || 0) ? "\r\n" : "\n";
};

/** Line endings as Overleaf stores them. */
export const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
