// @effect-diagnostics nodeBuiltinImport:off -- Pure Node SyncTeX WASM wrapper in @papilot/latex.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeZlib from "node:zlib";

let ansiEncoding: string | undefined;

export function windowsEncoding(): string {
  if (ansiEncoding) return ansiEncoding;
  const output = NodeChildProcess.execFileSync(
    NodePath.join(process.env.SystemRoot || "C:\\Windows", "System32/reg.exe"),
    ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "ACP"],
    { encoding: "utf8", windowsHide: true, timeout: 5000 },
  );
  const code = /\bACP\s+REG_SZ\s+(\d+)/i.exec(output)?.[1];
  const names: Record<string, string> = {
    "65001": "utf-8",
    "932": "shift_jis",
    "936": "gbk",
    "949": "euc-kr",
    "950": "big5",
    "874": "windows-874",
  };
  ansiEncoding = names[code || ""] || (code ? `windows-${code}` : "utf-8");
  return ansiEncoding;
}

const INPUT_LINE = /^(Input:\d+:)([^\r\n]*)/gm;
const NON_ASCII = /[^\x00-\x7f]/;

function hasWindowsRoot(file: string): boolean {
  return /^[a-z]:[\\/]/i.test(file) || file.startsWith("\\\\") || file.startsWith("//");
}

function isAbsolutePath(file: string, windows: boolean): boolean {
  if (!windows) return file.startsWith("/");
  return hasWindowsRoot(file) || file.startsWith("/") || file.startsWith("\\");
}

function resolvePlatformPath(file: string, windows: boolean, base?: string): string {
  if (windows && (hasWindowsRoot(file) || (base ? hasWindowsRoot(base) : false))) {
    const resolved = base ? NodePath.win32.resolve(base, file) : NodePath.win32.normalize(file);
    return resolved.replaceAll("\\", "/");
  }
  const slash = windows ? file.replaceAll("\\", "/") : file;
  const baseSlash = base && windows ? base.replaceAll("\\", "/") : base;
  return baseSlash ? NodePath.posix.resolve(baseSlash, slash) : NodePath.posix.normalize(slash);
}

function canonicalPath(file: string, windows: boolean, base?: string): string {
  const resolved = resolvePlatformPath(file, windows, base);
  return windows ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(root: string, file: string, windows: boolean): boolean {
  const base = canonicalPath(root, windows);
  const target = canonicalPath(file, windows);
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return target === base || target.startsWith(prefix);
}

function nonAsciiInputs(text: string): string[] {
  const inputs: string[] = [];
  for (const match of text.matchAll(INPUT_LINE)) {
    const input = match[2] ?? "";
    if (NON_ASCII.test(input)) inputs.push(input.replaceAll("\\", "/"));
  }
  return inputs;
}

export function windowsSynctex(
  data: Uint8Array,
  encoding: () => string = windowsEncoding,
  match?: (input: string) => boolean | number,
): Uint8Array {
  const compressed = data[0] === 0x1f && data[1] === 0x8b;
  const plain = compressed ? NodeZlib.gunzipSync(data) : data;
  let text: string;
  let legacy = false;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(plain);
    if (match) {
      const tally = (inputs: ReadonlyArray<string>) => {
        let existing = 0;
        let inRoot = 0;
        for (const input of inputs) {
          const result = match(input);
          const score = typeof result === "boolean" ? (result ? 1 : 0) : result;
          if (score >= 1) existing++;
          if (score >= 2) inRoot++;
        }
        return { existing, inRoot };
      };
      const utf8Inputs = nonAsciiInputs(text);
      const utf8Tally = tally(utf8Inputs);
      if (utf8Inputs.length && utf8Tally.existing < utf8Inputs.length) {
        try {
          const codec = encoding();
          if (!/^utf-?8$/i.test(codec)) {
            const candidate = new TextDecoder(codec, { fatal: true }).decode(plain);
            const legacyTally = tally(nonAsciiInputs(candidate));
            if (
              legacyTally.existing > utf8Tally.existing ||
              (legacyTally.existing === utf8Tally.existing && legacyTally.inRoot > utf8Tally.inRoot)
            ) {
              text = candidate;
              legacy = true;
            }
          }
        } catch {
          // Keep valid UTF-8 when the ANSI code page is unavailable or rejects the bytes.
        }
      }
    }
  } catch {
    text = new TextDecoder(encoding(), { fatal: true }).decode(plain);
    legacy = true;
  }
  const normalized = text.replace(
    INPUT_LINE,
    (_full, head: string, input: string) => head + input.replaceAll("\\", "/"),
  );
  if (!legacy && normalized === text) return data;
  const utf8 = Buffer.from(normalized, "utf8");
  return compressed ? NodeZlib.gzipSync(utf8) : utf8;
}

interface WasmMemory {
  readonly buffer: ArrayBuffer;
}

interface WasmModuleInstance {
  readonly exports: Record<string, unknown>;
}

interface WasmNamespace {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    module: object,
    imports: Record<string, Record<string, unknown>>,
  ) => WasmModuleInstance;
}

const wasmRuntime = (globalThis as unknown as { readonly WebAssembly: WasmNamespace }).WebAssembly;

export const SYNCTEX_WASM_ASSET_NAME = "synctex.wasm";
export const SYNCTEX_WASM_PATH = NodePath.resolve(import.meta.dirname, "./synctex.wasm");
export const SYNCTEX_WASM_LICENSE_ASSET_NAME = "synctex.wasm.LICENSE";
export const SYNCTEX_WASM_LICENSE_PATH = NodePath.resolve(
  import.meta.dirname,
  "./synctex.wasm.LICENSE",
);

export function loadSynctexWasmBytes(deps?: {
  readonly isSea?: () => boolean;
  readonly getRawAsset?: (key: string) => ArrayBuffer | ArrayBufferView;
  readonly readFileSync?: (url: URL) => Uint8Array;
}): Uint8Array {
  const isSea = deps?.isSea ?? NodeSea.isSea;
  if (isSea()) {
    const raw = (deps?.getRawAsset ?? NodeSea.getRawAsset)(SYNCTEX_WASM_ASSET_NAME);
    if (raw instanceof Uint8Array) return raw;
    if (ArrayBuffer.isView(raw)) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return new Uint8Array(raw);
  }
  const readFile = deps?.readFileSync ?? ((url: URL) => NodeFS.readFileSync(url));
  return readFile(new URL("./synctex.wasm", import.meta.url));
}

let compiled: object | undefined;
const wasmModule = () => (compiled ??= new wasmRuntime.Module(loadSynctexWasmBytes()));

interface WasmExports {
  readonly memory: WasmMemory;
  readonly _initialize?: () => void;
  readonly st_alloc: (size: number) => number;
  readonly st_free: (pointer: number) => void;
  readonly st_open: (output: number) => number;
  readonly st_close: () => void;
  readonly st_view: (input: number, line: number) => number;
  readonly st_results: () => number;
  readonly st_edit: (page: number, h: number, v: number) => number;
  readonly st_edit_results: () => number;
  readonly st_input_name: (tag: number) => number;
  readonly st_inputs: () => number;
  readonly st_input_results: () => number;
  readonly st_boxes: (page: number) => number;
  readonly st_box_results: () => number;
}

export type ViewResult = [number, number, number, number, number, number, number];

export interface EditResult {
  readonly input: string;
  readonly line: number;
}

export interface SynctexOptions {
  readonly cwd?: string;
  readonly root?: string;
  readonly encoding?: () => string;
  readonly exists?: (file: string) => boolean;
}

const ERRNO = {
  SUCCESS: 0,
  ACCES: 2,
  BADF: 8,
  INVAL: 28,
  NOENT: 44,
  NOTSUP: 58,
} as const;
const ROOT = 3;

function createWasiImports(
  memory: () => WasmMemory,
  directory: string,
  windows: boolean,
  options: SynctexOptions,
) {
  const files = new Map<number, { data: Uint8Array; position: number }>();
  let next = ROOT + 1;
  const view = () => new DataView(memory().buffer);
  const bytes = () => new Uint8Array(memory().buffer);
  const vectors = (iovs: number, count: number): Array<readonly [number, number]> =>
    Array.from({ length: count }, (_, i) => [
      view().getUint32(iovs + 8 * i, true),
      view().getUint32(iovs + 8 * i + 4, true),
    ]);
  const exists = options.exists ?? NodeFS.existsSync;
  const base = options.cwd ?? options.root ?? directory;
  const matchInput = (input: string) => {
    const candidate = resolvePlatformPath(input, windows, base);
    if (!exists(candidate)) return options.root ? 0 : false;
    if (!options.root) return true;
    return isInsideRoot(options.root, candidate, windows) ? 2 : 1;
  };
  return {
    environ_sizes_get(count: number, size: number) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return ERRNO.SUCCESS;
    },
    environ_get: () => ERRNO.SUCCESS,
    clock_time_get(_id: number, _precision: bigint, out: number) {
      view().setBigUint64(out, BigInt(Date.now()) * 1_000_000n, true);
      return ERRNO.SUCCESS;
    },
    fd_prestat_get(fd: number, out: number) {
      if (fd !== ROOT) return ERRNO.BADF;
      view().setUint8(out, 0);
      view().setUint32(out + 4, 1, true);
      return ERRNO.SUCCESS;
    },
    fd_prestat_dir_name(fd: number, pathPtr: number, length: number) {
      if (fd !== ROOT || length < 1) return ERRNO.BADF;
      bytes()[pathPtr] = 0x2f;
      return ERRNO.SUCCESS;
    },
    path_open(
      dir: number,
      _lookup: number,
      pathPtr: number,
      length: number,
      openFlags: number,
      _rights: bigint,
      _inherited: bigint,
      _fdFlags: number,
      out: number,
    ) {
      if (dir !== ROOT) return ERRNO.BADF;
      if (openFlags !== 0) return ERRNO.ACCES;
      const virtual = new TextDecoder().decode(bytes().subarray(pathPtr, pathPtr + length));
      const name = `${directory}/${virtual.replace(/^papilot\//, "")}`;
      let data: Uint8Array;
      try {
        if (!NodeFS.statSync(name).isFile()) return ERRNO.NOENT;
        data = NodeFS.readFileSync(name);
        if (windows) data = windowsSynctex(data, options.encoding, matchInput);
      } catch {
        return ERRNO.NOENT;
      }
      files.set(next, { data, position: 0 });
      view().setUint32(out, next++, true);
      return ERRNO.SUCCESS;
    },
    fd_fdstat_get(fd: number, out: number) {
      const type = fd <= 2 ? 2 : fd === ROOT ? 3 : files.has(fd) ? 4 : -1;
      if (type < 0) return ERRNO.BADF;
      view().setUint8(out, type);
      view().setUint16(out + 2, 0, true);
      view().setBigUint64(out + 8, 0xffffffffffffffffn, true);
      view().setBigUint64(out + 16, 0xffffffffffffffffn, true);
      return ERRNO.SUCCESS;
    },
    fd_read(fd: number, iovs: number, count: number, out: number) {
      const file = files.get(fd);
      if (!file) {
        if (fd === 0) {
          view().setUint32(out, 0, true);
          return ERRNO.SUCCESS;
        }
        return ERRNO.BADF;
      }
      let read = 0;
      for (const [at, size] of vectors(iovs, count)) {
        const chunk = file.data.subarray(file.position, file.position + size);
        bytes().set(chunk, at);
        file.position += chunk.length;
        read += chunk.length;
        if (chunk.length < size) break;
      }
      view().setUint32(out, read, true);
      return ERRNO.SUCCESS;
    },
    fd_seek(fd: number, offset: bigint, whence: number, out: number) {
      const file = files.get(fd);
      if (!file) return ERRNO.BADF;
      const basePos =
        whence === 0
          ? 0
          : whence === 1
            ? file.position
            : whence === 2
              ? file.data.length
              : Number.NaN;
      const position = basePos + Number(offset);
      if (!(position >= 0)) return ERRNO.INVAL;
      file.position = position;
      view().setBigUint64(out, BigInt(position), true);
      return ERRNO.SUCCESS;
    },
    fd_tell(fd: number, out: number) {
      const file = files.get(fd);
      if (!file) return ERRNO.BADF;
      view().setBigUint64(out, BigInt(file.position), true);
      return ERRNO.SUCCESS;
    },
    fd_write(fd: number, iovs: number, count: number, out: number) {
      if (fd > 2) return ERRNO.BADF;
      view().setUint32(
        out,
        vectors(iovs, count).reduce((sum, [, size]) => sum + size, 0),
        true,
      );
      return ERRNO.SUCCESS;
    },
    fd_close(fd: number) {
      return files.delete(fd) ? ERRNO.SUCCESS : ERRNO.BADF;
    },
    path_rename: () => ERRNO.NOTSUP,
    proc_exit(code: number) {
      throw new Error(`SyncTeX index exited with status ${code}`);
    },
  };
}

export class SynctexIndex {
  private exports: WasmExports | null;
  private inputsByKey = new Map<string, string[]>();
  private inputFiles = new Set<string>();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect SyncTeX WASM wrapper.
  private windows = process.platform === "win32";
  private base: string | undefined;
  private realPaths = new Map<string, string | null>();
  private open: boolean;

  constructor(pdf: string, options: SynctexOptions = {}) {
    this.base = options.cwd ?? options.root;
    let memory: WasmMemory | undefined;
    const instance = new wasmRuntime.Instance(wasmModule(), {
      wasi_snapshot_preview1: createWasiImports(
        () => memory!,
        NodePath.dirname(pdf),
        this.windows,
        options,
      ),
    });
    this.exports = instance.exports as unknown as WasmExports;
    memory = this.exports.memory;
    this.exports._initialize?.();
    const name = this.allocString(`/papilot/${NodePath.basename(pdf)}`);
    this.open = this.exports.st_open(name) !== 0;
    this.exports.st_free(name);
    if (this.open) this.indexInputs();
  }

  get isOpen(): boolean {
    return this.open;
  }

  private allocString(text: string): number {
    const encoded = new TextEncoder().encode(`${text}\0`);
    const at = this.exports!.st_alloc(encoded.length);
    if (!at) throw new Error("SyncTeX index ran out of memory");
    new Uint8Array(this.exports!.memory.buffer, at, encoded.length).set(encoded);
    return at;
  }

  private readString(pointer: number): string | null {
    if (!pointer || !this.exports) return null;
    const memory = new Uint8Array(this.exports.memory.buffer);
    let end = pointer;
    while (end < memory.length && memory[end] !== 0) end++;
    return new TextDecoder().decode(memory.subarray(pointer, end));
  }

  private realPathOf(file: string): string | null {
    if (this.realPaths.has(file)) return this.realPaths.get(file)!;
    let resolved: string | null = null;
    try {
      resolved = NodeFS.realpathSync(file);
    } catch {
      resolved = null;
    }
    this.realPaths.set(file, resolved);
    return resolved;
  }

  private indexInputs(): void {
    if (!this.exports) return;
    const count = this.exports.st_inputs();
    if (count <= 0) return;
    const tags = Array.from(
      new Int32Array(this.exports.memory.buffer, this.exports.st_input_results(), count),
    );
    const add = (key: string, recorded: string) => {
      let list = this.inputsByKey.get(key);
      if (!list) {
        list = [];
        this.inputsByKey.set(key, list);
      }
      if (!list.includes(recorded)) list.push(recorded);
    };
    for (const tag of tags) {
      const recorded = this.readString(this.exports.st_input_name(tag));
      if (!recorded) continue;
      const resolved = resolvePlatformPath(recorded, this.windows, this.base);
      add(this.windows ? resolved.toLowerCase() : resolved, recorded);
      const real = this.realPathOf(resolved);
      if (real) add(canonicalPath(real, this.windows), recorded);
      this.inputFiles.add(real ?? resolved);
    }
  }

  /** The files the build read, as real paths where they exist. */
  inputs(): string[] {
    return [...this.inputFiles];
  }

  private viewRecorded(recorded: string, line: number): ViewResult[] {
    if (!this.exports) return [];
    const name = this.allocString(recorded);
    const count = this.exports.st_view(name, line);
    this.exports.st_free(name);
    const rows: ViewResult[] = [];
    if (count > 0) {
      const data = new Float64Array(
        this.exports.memory.buffer,
        this.exports.st_results(),
        count * 7,
      );
      for (let i = 0; i < count; i++) {
        rows.push(Array.from(data.subarray(i * 7, i * 7 + 7)) as ViewResult);
      }
    }
    return rows;
  }

  view(input: string, line: number): ViewResult[] {
    if (!this.exports || !this.open) return [];
    const matched = new Set<string>();
    const resolved = resolvePlatformPath(input, this.windows, this.base);
    const keys = [this.windows ? resolved.toLowerCase() : resolved];
    const real = this.realPathOf(resolved);
    if (real) keys.push(canonicalPath(real, this.windows));
    for (const key of keys) {
      for (const recorded of this.inputsByKey.get(key) ?? []) {
        matched.add(recorded);
      }
    }
    if (matched.size) {
      const rows: ViewResult[] = [];
      for (const recorded of matched) {
        rows.push(...this.viewRecorded(recorded, line));
      }
      return rows;
    }
    if (this.base || isAbsolutePath(input, this.windows)) return [];
    return this.viewRecorded(this.windows ? input.replaceAll("\\", "/") : input, line);
  }

  edit(page: number, x: number, y: number): EditResult[] {
    if (!this.exports || !this.open) return [];
    const count = this.exports.st_edit(page, x, y);
    if (count <= 0) return [];
    const pairs = Array.from(
      new Int32Array(this.exports.memory.buffer, this.exports.st_edit_results(), count * 2),
    );
    const rows: EditResult[] = [];
    for (let i = 0; i < count; i++) {
      const input = this.readString(this.exports.st_input_name(pairs[i * 2]!));
      const line = pairs[i * 2 + 1]!;
      if (input && line > 0) rows.push({ input, line });
    }
    return rows;
  }

  close(): void {
    if (!this.exports) return;
    this.exports.st_close();
    this.exports = null;
    this.inputsByKey.clear();
    this.inputFiles.clear();
    this.realPaths.clear();
  }
}

const isWindowsPath = (value: string) =>
  /^[a-z]:[\\/]/i.test(value) || value.startsWith("\\\\") || value.startsWith("//");

const pathApi = (a: string, b?: string) =>
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect path helper.
  process.platform === "win32" || isWindowsPath(a) || (b ? isWindowsPath(b) : false)
    ? NodePath.win32
    : NodePath;

export function resolveSynctexInput(input: string, base: string): string {
  return pathApi(input, base).resolve(base, input);
}

function tryRealpath(filePath: string): string | null {
  try {
    return typeof NodeFS.realpathSync.native === "function"
      ? NodeFS.realpathSync.native(filePath)
      : NodeFS.realpathSync(filePath);
  } catch {
    try {
      return NodeFS.realpathSync(filePath);
    } catch {
      return null;
    }
  }
}

function insideByDevIno(api: typeof NodePath, realRoot: string, realTarget: string): string | null {
  let rootStat: NodeFS.Stats;
  try {
    rootStat = NodeFS.statSync(realRoot);
  } catch {
    return null;
  }
  const trailing: string[] = [];
  let cursor = realTarget;
  while (true) {
    try {
      const stat = NodeFS.statSync(cursor);
      if (stat.dev === rootStat.dev && stat.ino === rootStat.ino) {
        if (trailing.length === 0) return null;
        return trailing.reverse().join("/");
      }
    } catch {
      return null;
    }
    const parent = api.dirname(cursor);
    if (parent === cursor) return null;
    const base = api.basename(cursor);
    if (base === "..") return null;
    trailing.push(base);
    cursor = parent;
  }
}

function insideLexical(api: typeof NodePath, base: string, file: string): string | null {
  const relative = api.relative(base, file);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${api.sep}`) ||
    api.isAbsolute(relative)
  ) {
    return null;
  }
  return relative.split(api.sep).join("/");
}

/**
 * Resolves `target` canonically via native realpath and verifies it resides strictly inside
 * `root`, handling case-insensitive filesystems via native realpath and `(dev, ino)` fallback.
 * Returns `null` if either path does not exist or if any symlink escapes `root`.
 */
export function canonicalInside(
  root: string,
  target: string,
): { readonly relative: string; readonly realPath: string } | null {
  const api = pathApi(root, target);
  const realRoot = tryRealpath(root);
  const realTarget = tryRealpath(target);
  if (realRoot === null || realTarget === null) return null;
  const relative =
    insideLexical(api, realRoot, realTarget) ?? insideByDevIno(api, realRoot, realTarget);
  if (!relative) return null;
  return { relative, realPath: realTarget };
}

export function relativeInside(root: string, target: string): string | null {
  const api = pathApi(root, target);
  const realRoot = tryRealpath(root);
  if (realRoot !== null) {
    const realTarget = tryRealpath(target);
    if (realTarget !== null) {
      return insideLexical(api, realRoot, realTarget) ?? insideByDevIno(api, realRoot, realTarget);
    }
    // Reject dangling symlinks at target.
    try {
      if (NodeFS.lstatSync(target).isSymbolicLink()) return null;
    } catch {
      // Target itself does not exist; verify its deepest existing ancestor stays inside realRoot.
    }
    let ancestor = api.dirname(target);
    const trailing: string[] = [api.basename(target)];
    while (true) {
      const realAncestor = tryRealpath(ancestor);
      if (realAncestor !== null) {
        const ancestorRel =
          realAncestor === realRoot
            ? ""
            : (insideLexical(api, realRoot, realAncestor) ??
              insideByDevIno(api, realRoot, realAncestor));
        if (ancestorRel === null) {
          return null;
        }
        const combined = ancestorRel
          ? `${ancestorRel}/${trailing.reverse().join("/")}`
          : trailing.reverse().join("/");
        return insideLexical(NodePath.posix, "/", `/${combined}`);
      }
      const next = api.dirname(ancestor);
      if (next === ancestor) break;
      trailing.push(api.basename(ancestor));
      ancestor = next;
    }
  }
  return insideLexical(api, root, target);
}

export function parseSynctex(
  output: string,
): { readonly input: string; readonly line: number } | null {
  const input = /^Input:(.*)$/m.exec(output)?.[1];
  const line = Number(/^Line:(\d+)$/m.exec(output)?.[1]);
  return input && line > 0 ? { input: NodePath.normalize(input), line } : null;
}

export interface SyncBox {
  readonly page: number;
  readonly x: number;
  readonly y: number;
  readonly h: number;
  readonly v: number;
  readonly W: number;
  readonly H: number;
}

export function parseSynctexView(output: string): SyncBox[] {
  const boxes: Array<Partial<Record<keyof SyncBox, number>>> = [];
  for (const line of output.split("\n")) {
    const match = /^(Page|x|y|h|v|W|H):(-?[\d.]+)\s*$/.exec(line);
    if (!match) continue;
    const field = match[1]!;
    const value = Number(match[2]!);
    if (field === "Page") boxes.push({ page: value - 1 });
    else if (boxes.length) boxes[boxes.length - 1]![field as keyof SyncBox] = value;
  }
  return boxes.filter((box): box is SyncBox =>
    (["page", "x", "y", "h", "v", "W", "H"] as const).every((key) => Number.isFinite(box[key])),
  );
}
