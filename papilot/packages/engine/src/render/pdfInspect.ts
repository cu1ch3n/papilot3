// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib with strict output bounds for PDF FlateDecode streams.
import * as NodeZlib from "node:zlib";

export const MAX_METADATA_STREAM_DECODED_BYTES = 256 * 1024;
export const MAX_STRUCTURAL_STREAM_DECODED_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_DECODED_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_INSPECT_MS = 250;
export const DEFAULT_MAX_INSPECT_STEPS = 100_000;
const MAX_FILTER_CHAIN = 16;
const MAX_CMAP_MAPPINGS = 131_072;

export interface PagePdfMetadata {
  readonly ambiguousUnicodes: ReadonlySet<number>;
  readonly allUnicodesAmbiguous: boolean;
  readonly hasBlendModes: boolean;
  readonly blendModesInvoked: ReadonlySet<string>;
}

interface XrefEntry {
  readonly kind: "uncompressed" | "compressed";
  readonly offsetOrObjStm: number;
  readonly indexInObjStm: number;
}

interface PdfRef {
  readonly objNum: number;
  readonly genNum: number;
}

interface PdfStream {
  readonly dictText: string;
  readonly rawBytes: Uint8Array;
}

interface DecodedStreamResult {
  readonly ok: boolean;
  readonly bytes?: Uint8Array;
  readonly bytesProcessed?: number;
  readonly reason?: "budget-exceeded" | "unsupported-filter" | "decode-error" | "deadline-exceeded";
}

interface CachedCMapResult {
  readonly ambiguous: ReadonlySet<number>;
  readonly failed: boolean;
}

interface Budget {
  remaining: number;
}

interface ExecutionGuard {
  steps: number;
  readonly maxSteps: number;
  readonly deadlineAt: number;
  readonly now: () => number;
  exceeded: boolean;
}

function tickGuard(guard: ExecutionGuard | undefined, weight = 1): boolean {
  if (!guard) return true;
  if (guard.exceeded) return false;
  guard.steps += weight;
  if (guard.steps > guard.maxSteps) {
    guard.exceeded = true;
    return false;
  }
  if ((guard.steps === 1 || (guard.steps & 15) === 0) && guard.now() > guard.deadlineAt) {
    guard.exceeded = true;
    return false;
  }
  return true;
}

function chargeBudget(budget: Budget, bytes: number): void {
  if (bytes > 0) {
    budget.remaining = Math.max(0, budget.remaining - bytes);
  }
}

const DELIM_BYTES = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

function isWs(byte: number): boolean {
  return (
    byte === 0x00 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0c ||
    byte === 0x0d ||
    byte === 0x20
  );
}

function isDelim(byte: number): boolean {
  return DELIM_BYTES.has(byte);
}

function bytesToLatin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, Math.max(0, end - start)).toString(
    "latin1",
  );
}

function indexOfAscii(
  haystack: Uint8Array,
  needle: string,
  from = 0,
  to = haystack.length,
): number {
  const nLen = needle.length;
  if (nLen === 0) return from;
  const limit = Math.min(to, haystack.length) - nLen;
  const first = needle.charCodeAt(0);
  for (let i = Math.max(0, from); i <= limit; i++) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function lastIndexOfAscii(
  haystack: Uint8Array,
  needle: string,
  from = haystack.length,
  minIndex = 0,
): number {
  const nLen = needle.length;
  if (nLen === 0) return from;
  const first = needle.charCodeAt(0);
  const floor = Math.max(0, minIndex);
  for (let i = Math.min(from, haystack.length - nLen); i >= floor; i--) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function skipWsAndComments(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (isWs(c)) {
      i += 1;
    } else if (c === 0x25 /* % */) {
      while (i < text.length && text.charCodeAt(i) !== 0x0a && text.charCodeAt(i) !== 0x0d) i += 1;
    } else {
      break;
    }
  }
  return i;
}

/**
 * Extracts the balanced top-level `<< ... >>` dictionary starting at or after `startPos`,
 * skipping nested dicts, literal strings `( ... )`, hex strings `< ... >`, and comments.
 */
function extractBalancedDict(text: string, startPos = 0): { dict: string; end: number } | null {
  const open = text.indexOf("<<", startPos);
  if (open === -1) return null;
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "%") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "(") {
      let paren = 1;
      i += 1;
      while (i < text.length && paren > 0) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === "(") paren += 1;
        else if (text[i] === ")") paren -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === "<" && text[i + 1] === "<") {
      depth += 1;
      i += 2;
      continue;
    }
    if (ch === ">" && text[i + 1] === ">") {
      depth -= 1;
      i += 2;
      if (depth === 0) {
        return { dict: text.slice(open, i), end: i };
      }
      continue;
    }
    i += 1;
  }
  return null;
}

function readTokenOrComposite(
  text: string,
  startPos: number,
): { value: string; end: number } | null {
  const pos = skipWsAndComments(text, startPos);
  if (pos >= text.length) return null;
  const ch = text[pos]!;
  if (ch === "<" && text[pos + 1] === "<") {
    const d = extractBalancedDict(text, pos);
    return d ? { value: d.dict, end: d.end } : null;
  }
  if (ch === "[") {
    let depth = 1;
    let i = pos + 1;
    while (i < text.length && depth > 0) {
      const c = text[i]!;
      if (c === "%") {
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
        continue;
      }
      if (c === "(") {
        let p = 1;
        i += 1;
        while (i < text.length && p > 0) {
          if (text[i] === "\\") {
            i += 2;
            continue;
          }
          if (text[i] === "(") p += 1;
          else if (text[i] === ")") p -= 1;
          i += 1;
        }
        continue;
      }
      if (c === "[") depth += 1;
      else if (c === "]") depth -= 1;
      i += 1;
    }
    return { value: text.slice(pos, i), end: i };
  }
  if (ch === "(") {
    let p = 1;
    let i = pos + 1;
    while (i < text.length && p > 0) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === "(") p += 1;
      else if (text[i] === ")") p -= 1;
      i += 1;
    }
    return { value: text.slice(pos, i), end: i };
  }
  if (ch === "<") {
    const close = text.indexOf(">", pos + 1);
    const end = close === -1 ? text.length : close + 1;
    return { value: text.slice(pos, end), end };
  }
  if (ch === "/") {
    let i = pos + 1;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (isWs(code) || isDelim(code)) break;
      i += 1;
    }
    return { value: text.slice(pos, i), end: i };
  }
  let i = pos;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isWs(code) || isDelim(code)) break;
    i += 1;
  }
  if (i === pos) return null;
  const first = text.slice(pos, i);
  // Check for indirect reference `<num> <gen> R`.
  if (/^\d+$/.test(first)) {
    const p2 = skipWsAndComments(text, i);
    let i2 = p2;
    while (i2 < text.length && text.charCodeAt(i2) >= 0x30 && text.charCodeAt(i2) <= 0x39) i2 += 1;
    if (i2 > p2) {
      const p3 = skipWsAndComments(text, i2);
      if (
        text[p3] === "R" &&
        (p3 + 1 >= text.length || isWs(text.charCodeAt(p3 + 1)) || isDelim(text.charCodeAt(p3 + 1)))
      ) {
        return { value: `${first} ${text.slice(p2, i2)} R`, end: p3 + 1 };
      }
    }
  }
  return { value: first, end: i };
}

/** Parses top-level `/Key Value` pairs from a `<< ... >>` PDF dictionary string. */
function parseDictEntries(dictText: string): Map<string, string> {
  const entries = new Map<string, string>();
  const trimmed = dictText.trim();
  if (!trimmed.startsWith("<<") || !trimmed.endsWith(">>")) return entries;
  const inner = trimmed.slice(2, -2);
  let pos = 0;
  while (pos < inner.length) {
    pos = skipWsAndComments(inner, pos);
    if (pos >= inner.length) break;
    if (inner[pos] !== "/") {
      const skipped = readTokenOrComposite(inner, pos);
      if (!skipped || skipped.end <= pos) break;
      pos = skipped.end;
      continue;
    }
    const keyTok = readTokenOrComposite(inner, pos);
    if (!keyTok) break;
    const valTok = readTokenOrComposite(inner, keyTok.end);
    if (!valTok) break;
    entries.set(decodePdfName(keyTok.value), valTok.value);
    pos = valTok.end;
  }
  return entries;
}

function parseArrayItems(arrayText: string): string[] {
  const trimmed = arrayText.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let pos = 0;
  while (pos < inner.length) {
    const tok = readTokenOrComposite(inner, pos);
    if (!tok || tok.end <= pos) break;
    items.push(tok.value);
    pos = tok.end;
  }
  return items;
}

function parseRef(value: string | undefined): PdfRef | null {
  if (!value) return null;
  const m = /^(\d+)\s+(\d+)\s+R$/.exec(value.trim());
  if (!m) return null;
  return { objNum: Number.parseInt(m[1]!, 10), genNum: Number.parseInt(m[2]!, 10) };
}

function parseIntValue(value: string | undefined): number | null {
  if (!value) return null;
  const m = /^-?\d+$/.exec(value.trim());
  return m ? Number.parseInt(m[0], 10) : null;
}

function decodePdfName(name: string): string {
  const raw = name.startsWith("/") ? name.slice(1) : name;
  return raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function decodeAsciiHex(
  input: Uint8Array,
  limit: number,
  guard?: ExecutionGuard,
): DecodedStreamResult {
  const out: number[] = [];
  let hi = -1;
  for (let i = 0; i < input.length; i++) {
    if ((i & 255) === 0 && !tickGuard(guard, 1)) {
      return { ok: false, reason: "deadline-exceeded", bytesProcessed: out.length };
    }
    const b = input[i]!;
    if (b === 0x3e /* > */) break;
    if (isWs(b)) continue;
    let nibble = -1;
    if (b >= 0x30 && b <= 0x39) nibble = b - 0x30;
    else if (b >= 0x41 && b <= 0x46) nibble = b - 0x41 + 10;
    else if (b >= 0x61 && b <= 0x66) nibble = b - 0x61 + 10;
    else return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
    if (hi === -1) {
      hi = nibble;
    } else {
      if (out.length >= limit) {
        return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
      }
      out.push((hi << 4) | nibble);
      hi = -1;
    }
  }
  if (hi !== -1) {
    if (out.length >= limit) {
      return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
    }
    out.push(hi << 4);
  }
  return { ok: true, bytes: Uint8Array.from(out), bytesProcessed: out.length };
}

function decodeAscii85(
  input: Uint8Array,
  limit: number,
  guard?: ExecutionGuard,
): DecodedStreamResult {
  const out: number[] = [];
  const tuple: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if ((i & 255) === 0 && !tickGuard(guard, 1)) {
      return { ok: false, reason: "deadline-exceeded", bytesProcessed: out.length };
    }
    const b = input[i]!;
    if (isWs(b)) continue;
    if (b === 0x7e /* ~ */) {
      if (input[i + 1] === 0x3e /* > */) break;
      return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
    }
    if (b === 0x7a /* z */) {
      if (tuple.length !== 0) {
        return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
      }
      if (out.length + 4 > limit) {
        return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
      }
      out.push(0, 0, 0, 0);
      continue;
    }
    if (b < 0x21 || b > 0x75) {
      return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
    }
    tuple.push(b - 0x21);
    if (tuple.length === 5) {
      let val = 0;
      for (const d of tuple) val = val * 85 + d;
      if (val > 0xffffffff) {
        return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
      }
      if (out.length + 4 > limit) {
        return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
      }
      out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
      tuple.length = 0;
    }
  }
  if (tuple.length === 1) {
    return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
  }
  if (tuple.length > 1) {
    const count = tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let val = 0;
    for (const d of tuple) val = val * 85 + d;
    if (val > 0xffffffff) {
      return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
    }
    const emit = count - 1;
    if (out.length + emit > limit) {
      return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
    }
    if (emit >= 1) out.push((val >>> 24) & 0xff);
    if (emit >= 2) out.push((val >>> 16) & 0xff);
    if (emit >= 3) out.push((val >>> 8) & 0xff);
  }
  return { ok: true, bytes: Uint8Array.from(out), bytesProcessed: out.length };
}

function decodeRunLength(
  input: Uint8Array,
  limit: number,
  guard?: ExecutionGuard,
): DecodedStreamResult {
  const out: number[] = [];
  let i = 0;
  let iter = 0;
  while (i < input.length) {
    if ((iter++ & 255) === 0 && !tickGuard(guard, 1)) {
      return { ok: false, reason: "deadline-exceeded", bytesProcessed: out.length };
    }
    const length = input[i++]!;
    if (length === 128) break;
    if (length < 128) {
      const count = length + 1;
      if (i + count > input.length) {
        return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
      }
      if (out.length + count > limit) {
        return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
      }
      for (let k = 0; k < count; k++) out.push(input[i++]!);
    } else {
      const count = 257 - length;
      if (i >= input.length) {
        return { ok: false, reason: "decode-error", bytesProcessed: Math.max(out.length, 1) };
      }
      if (out.length + count > limit) {
        return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
      }
      const byte = input[i++]!;
      for (let k = 0; k < count; k++) out.push(byte);
    }
  }
  return { ok: true, bytes: Uint8Array.from(out), bytesProcessed: out.length };
}

function decodeLzw(
  input: Uint8Array,
  earlyChange: number,
  limit: number,
  guard?: ExecutionGuard,
): DecodedStreamResult {
  let bitPos = 0;
  const totalBits = input.length * 8;
  const readBits = (n: number): number => {
    if (bitPos + n > totalBits) return -1;
    let v = 0;
    for (let k = 0; k < n; k++) {
      const byte = input[bitPos >> 3]!;
      const shift = 7 - (bitPos & 7);
      v = (v << 1) | ((byte >> shift) & 1);
      bitPos += 1;
    }
    return v;
  };

  let dict: Uint8Array[] = [];
  const reset = () => {
    dict = [];
    for (let i = 0; i < 256; i++) dict.push(Uint8Array.of(i));
    dict.push(new Uint8Array(0)); // 256 Clear
    dict.push(new Uint8Array(0)); // 257 EOD
  };
  reset();
  let codeLen = 9;
  let prev: Uint8Array | null = null;
  const chunks: Uint8Array[] = [];
  let outLen = 0;
  let iter = 0;

  while (true) {
    if ((iter++ & 255) === 0 && !tickGuard(guard, 1)) {
      return { ok: false, reason: "deadline-exceeded", bytesProcessed: outLen };
    }
    const code = readBits(codeLen);
    if (code === -1 || code === 257) break;
    if (code === 256) {
      reset();
      codeLen = 9;
      prev = null;
      continue;
    }
    let entry: Uint8Array;
    if (code < dict.length) {
      entry = dict[code]!;
    } else if (code === dict.length && prev !== null) {
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev);
      entry[prev.length] = prev[0]!;
    } else {
      return { ok: false, reason: "decode-error", bytesProcessed: Math.max(outLen, 1) };
    }
    outLen += entry.length;
    if (outLen > limit) return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
    chunks.push(entry);
    if (prev !== null && dict.length < 4096) {
      const next = new Uint8Array(prev.length + 1);
      next.set(prev);
      next[prev.length] = entry[0]!;
      dict.push(next);
      const threshold = (1 << codeLen) - (earlyChange ? 1 : 0);
      if (dict.length === threshold && codeLen < 12) {
        codeLen += 1;
      }
    }
    prev = entry;
  }

  const out = new Uint8Array(outLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return { ok: true, bytes: out, bytesProcessed: outLen };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function applyPredictor(
  data: Uint8Array,
  parmsDict: Map<string, string> | null,
  limit: number,
  guard?: ExecutionGuard,
): DecodedStreamResult {
  if (!parmsDict) return { ok: true, bytes: data, bytesProcessed: 0 };
  const predictor = parseIntValue(parmsDict.get("Predictor")) ?? 1;
  if (predictor === 1) return { ok: true, bytes: data, bytesProcessed: 0 };
  const columns = parseIntValue(parmsDict.get("Columns")) ?? 1;
  const colors = parseIntValue(parmsDict.get("Colors")) ?? 1;
  const bpc = parseIntValue(parmsDict.get("BitsPerComponent")) ?? 8;
  if (
    !Number.isSafeInteger(columns) ||
    !Number.isSafeInteger(colors) ||
    !Number.isSafeInteger(bpc) ||
    columns <= 0 ||
    colors <= 0 ||
    bpc <= 0 ||
    bpc > 32
  ) {
    return { ok: false, reason: "decode-error", bytesProcessed: Math.min(data.length, limit) };
  }

  const bytesPerPixel = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowBits = columns * colors * bpc;
  const rowBytes = Math.ceil(rowBits / 8);
  if (!Number.isSafeInteger(rowBits) || !Number.isSafeInteger(rowBytes) || rowBytes <= 0) {
    return { ok: false, reason: "decode-error", bytesProcessed: Math.min(data.length, limit) };
  }

  if (predictor === 2) {
    // TIFF Predictor 2 (horizontal differencing, 8-bit components).
    if (bpc !== 8) {
      return {
        ok: false,
        reason: "unsupported-filter",
        bytesProcessed: Math.min(data.length, limit),
      };
    }
    if (data.length > limit) {
      return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
    }
    const out = new Uint8Array(data);
    for (let rowStart = 0; rowStart < out.length; rowStart += rowBytes) {
      if ((rowStart & 4095) === 0 && !tickGuard(guard, 1)) {
        return { ok: false, reason: "deadline-exceeded", bytesProcessed: rowStart };
      }
      const rowEnd = Math.min(rowStart + rowBytes, out.length);
      for (let i = rowStart + bytesPerPixel; i < rowEnd; i++) {
        out[i] = (out[i]! + out[i - bytesPerPixel]!) & 0xff;
      }
    }
    return { ok: true, bytes: out, bytesProcessed: out.length };
  }

  if (predictor >= 10 && predictor <= 15) {
    const stride = rowBytes + 1;
    if (!Number.isSafeInteger(stride) || stride <= 1) {
      return { ok: false, reason: "decode-error", bytesProcessed: Math.min(data.length, limit) };
    }
    if (data.length > 0 && data.length % stride !== 0) {
      return {
        ok: false,
        reason: "decode-error",
        bytesProcessed: Math.max(1, Math.min(data.length, limit)),
      };
    }
    const rows = data.length / stride;
    const outLen = rows * rowBytes;
    if (outLen > limit) return { ok: false, reason: "budget-exceeded", bytesProcessed: limit };
    const out = new Uint8Array(outLen);
    for (let r = 0; r < rows; r++) {
      if ((r & 63) === 0 && !tickGuard(guard, 1)) {
        return { ok: false, reason: "deadline-exceeded", bytesProcessed: r * rowBytes };
      }
      const srcRow = r * stride;
      const dstRow = r * rowBytes;
      const filterType = data[srcRow]!;
      for (let x = 0; x < rowBytes; x++) {
        const raw = data[srcRow + 1 + x]!;
        const left = x >= bytesPerPixel ? out[dstRow + x - bytesPerPixel]! : 0;
        const up = r > 0 ? out[dstRow - rowBytes + x]! : 0;
        const upLeft =
          r > 0 && x >= bytesPerPixel ? out[dstRow - rowBytes + x - bytesPerPixel]! : 0;
        let val = raw;
        if (filterType === 0) val = raw;
        else if (filterType === 1) val = (raw + left) & 0xff;
        else if (filterType === 2) val = (raw + up) & 0xff;
        else if (filterType === 3) val = (raw + ((left + up) >> 1)) & 0xff;
        else if (filterType === 4) val = (raw + paeth(left, up, upLeft)) & 0xff;
        else {
          return {
            ok: false,
            reason: "decode-error",
            bytesProcessed: Math.max(1, dstRow + x),
          };
        }
        out[dstRow + x] = val;
      }
    }
    return { ok: true, bytes: out, bytesProcessed: out.length };
  }

  return {
    ok: false,
    reason: "unsupported-filter",
    bytesProcessed: Math.min(data.length, limit),
  };
}

export function decodePdfStreamBytes(
  rawBytes: Uint8Array,
  dictEntries: Map<string, string>,
  perStreamLimit: number,
  budget: Budget,
  guard?: ExecutionGuard,
): DecodedStreamResult {
  const effectiveLimit = Math.min(perStreamLimit, budget.remaining);
  if (effectiveLimit <= 0) return { ok: false, reason: "budget-exceeded", bytesProcessed: 0 };

  const filterRaw = dictEntries.get("Filter")?.trim();
  if (!filterRaw) {
    if (rawBytes.length > effectiveLimit) {
      chargeBudget(budget, effectiveLimit);
      return { ok: false, reason: "budget-exceeded", bytesProcessed: effectiveLimit };
    }
    chargeBudget(budget, rawBytes.length);
    return { ok: true, bytes: rawBytes, bytesProcessed: rawBytes.length };
  }

  const filters = filterRaw.startsWith("[")
    ? parseArrayItems(filterRaw).map(decodePdfName)
    : [decodePdfName(filterRaw)];
  if (filters.length > MAX_FILTER_CHAIN) {
    return { ok: false, reason: "unsupported-filter", bytesProcessed: 0 };
  }

  const parmsRaw = dictEntries.get("DecodeParms")?.trim();
  const parmsList: Array<Map<string, string> | null> = [];
  if (parmsRaw) {
    if (parmsRaw.startsWith("[")) {
      for (const item of parseArrayItems(parmsRaw)) {
        parmsList.push(item.trim().startsWith("<<") ? parseDictEntries(item) : null);
      }
    } else if (parmsRaw.startsWith("<<")) {
      parmsList.push(parseDictEntries(parmsRaw));
    }
  }

  let current = rawBytes;
  let totalCharged = 0;
  for (let idx = 0; idx < filters.length; idx++) {
    if (!tickGuard(guard, 1)) {
      return { ok: false, reason: "deadline-exceeded", bytesProcessed: totalCharged };
    }
    const name = filters[idx]!;
    const parms = parmsList[idx] ?? null;
    const stepLimit = Math.min(perStreamLimit, budget.remaining);
    if (stepLimit <= 0) {
      return { ok: false, reason: "budget-exceeded", bytesProcessed: totalCharged };
    }

    if (name === "ASCIIHexDecode" || name === "AHx") {
      const res = decodeAsciiHex(current, stepLimit, guard);
      const charged = res.bytesProcessed ?? res.bytes?.length ?? 0;
      chargeBudget(budget, charged);
      totalCharged += charged;
      if (!res.ok || !res.bytes) return { ...res, bytesProcessed: totalCharged };
      current = res.bytes;
    } else if (name === "ASCII85Decode" || name === "A85") {
      const res = decodeAscii85(current, stepLimit, guard);
      const charged = res.bytesProcessed ?? res.bytes?.length ?? 0;
      chargeBudget(budget, charged);
      totalCharged += charged;
      if (!res.ok || !res.bytes) return { ...res, bytesProcessed: totalCharged };
      current = res.bytes;
    } else if (name === "RunLengthDecode" || name === "RL") {
      const res = decodeRunLength(current, stepLimit, guard);
      const charged = res.bytesProcessed ?? res.bytes?.length ?? 0;
      chargeBudget(budget, charged);
      totalCharged += charged;
      if (!res.ok || !res.bytes) return { ...res, bytesProcessed: totalCharged };
      current = res.bytes;
    } else if (name === "LZWDecode" || name === "LZW") {
      const earlyChange = parseIntValue(parms?.get("EarlyChange")) ?? 1;
      const res = decodeLzw(current, earlyChange, stepLimit, guard);
      const lzwCharged = res.bytesProcessed ?? res.bytes?.length ?? 0;
      chargeBudget(budget, lzwCharged);
      totalCharged += lzwCharged;
      if (!res.ok || !res.bytes) return { ...res, bytesProcessed: totalCharged };
      const predLimit = Math.min(perStreamLimit, budget.remaining);
      const pred = applyPredictor(res.bytes, parms, predLimit, guard);
      const predCharged = pred.bytesProcessed ?? 0;
      chargeBudget(budget, predCharged);
      totalCharged += predCharged;
      if (!pred.ok || !pred.bytes) return { ...pred, bytesProcessed: totalCharged };
      current = pred.bytes;
    } else if (name === "FlateDecode" || name === "Fl") {
      let inflated: Uint8Array;
      try {
        // Bound native zlib output allocation so decompression bombs fail immediately.
        const buf = NodeZlib.inflateSync(current, { maxOutputLength: stepLimit + 1 });
        if (buf.length > stepLimit) {
          chargeBudget(budget, stepLimit);
          totalCharged += stepLimit;
          return { ok: false, reason: "budget-exceeded", bytesProcessed: totalCharged };
        }
        inflated = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        chargeBudget(budget, inflated.length);
        totalCharged += inflated.length;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
          chargeBudget(budget, stepLimit);
          totalCharged += stepLimit;
          return { ok: false, reason: "budget-exceeded", bytesProcessed: totalCharged };
        }
        const errCharge = Math.max(1, Math.min(current.length, stepLimit));
        chargeBudget(budget, errCharge);
        totalCharged += errCharge;
        return { ok: false, reason: "decode-error", bytesProcessed: totalCharged };
      }
      const predLimit = Math.min(perStreamLimit, budget.remaining);
      const pred = applyPredictor(inflated, parms, predLimit, guard);
      const predCharged = pred.bytesProcessed ?? 0;
      chargeBudget(budget, predCharged);
      totalCharged += predCharged;
      if (!pred.ok || !pred.bytes) return { ...pred, bytesProcessed: totalCharged };
      current = pred.bytes;
    } else {
      return { ok: false, reason: "unsupported-filter", bytesProcessed: totalCharged };
    }
  }

  return { ok: true, bytes: current, bytesProcessed: totalCharged };
}

function decodeHexToSingleCodePoint(hex: string): number | null {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 2 !== 0) return null;
  if (clean.length <= 4) {
    const u = Number.parseInt(clean, 16);
    return Number.isFinite(u) && u > 0 ? u : null;
  }
  if (clean.length === 8) {
    const hi = Number.parseInt(clean.slice(0, 4), 16);
    const lo = Number.parseInt(clean.slice(4, 8), 16);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      return 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
    }
  }
  return null;
}

export function collectCMapCollisions(
  cmapText: string,
  ambiguous: Set<number>,
  guard?: ExecutionGuard,
): boolean {
  const seenUnicode = new Map<number, string>();
  let mappingCount = 0;
  const record = (srcKey: string, cp: number | null): boolean => {
    mappingCount += 1;
    if (mappingCount > MAX_CMAP_MAPPINGS) return false;
    if ((mappingCount & 255) === 0 && !tickGuard(guard, 1)) return false;
    if (cp === null) return true;
    const prev = seenUnicode.get(cp);
    if (prev !== undefined && prev !== srcKey) {
      ambiguous.add(cp);
    } else {
      seenUnicode.set(cp, srcKey);
    }
    return true;
  };

  for (const match of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    if (!tickGuard(guard, 1)) return false;
    const body = match[1] ?? "";
    for (const pair of body.matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
      const src = (pair[1] ?? "").replace(/\s+/g, "").toUpperCase();
      const dst = pair[2] ?? "";
      if (!record(src, decodeHexToSingleCodePoint(dst))) return false;
    }
  }

  for (const match of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    if (!tickGuard(guard, 1)) return false;
    const body = match[1] ?? "";
    for (const entry of body.matchAll(
      /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:<([0-9A-Fa-f\s]+)>|\[([\s\S]*?)\])/g,
    )) {
      if (!tickGuard(guard, 1)) return false;
      const loHex = (entry[1] ?? "").replace(/\s+/g, "");
      const hiHex = (entry[2] ?? "").replace(/\s+/g, "");
      if (loHex.length === 0 || hiHex.length === 0 || loHex.length > 8 || hiHex.length > 8) {
        return false;
      }
      const lo = Number.parseInt(loHex, 16);
      const hi = Number.parseInt(hiHex, 16);
      if (
        !Number.isSafeInteger(lo) ||
        !Number.isSafeInteger(hi) ||
        lo < 0 ||
        hi < lo ||
        hi - lo > 0xffff
      ) {
        return false;
      }
      if (entry[3] !== undefined) {
        const base = decodeHexToSingleCodePoint(entry[3]);
        if (base === null) continue;
        for (let code = lo; code <= hi; code++) {
          if (
            !record(code.toString(16).toUpperCase().padStart(loHex.length, "0"), base + (code - lo))
          ) {
            return false;
          }
        }
      } else if (entry[4] !== undefined) {
        const items = [...entry[4].matchAll(/<([0-9A-Fa-f\s]+)>/g)];
        for (let k = 0; k < items.length && lo + k <= hi; k++) {
          const code = lo + k;
          if (
            !record(
              code.toString(16).toUpperCase().padStart(loHex.length, "0"),
              decodeHexToSingleCodePoint(items[k]![1] ?? ""),
            )
          ) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function readBigEndianUInt(bytes: Uint8Array, offset: number, width: number): number {
  let value = 0;
  for (let i = 0; i < width; i++) {
    value = value * 256 + bytes[offset + i]!;
  }
  return value;
}

function isNonNormalBlendModeValue(raw: string): boolean {
  const trimmed = raw.trim();
  const names = trimmed.startsWith("[")
    ? parseArrayItems(trimmed).map(decodePdfName)
    : trimmed.startsWith("/")
      ? [decodePdfName(trimmed)]
      : [];
  return names.some((n) => n.length > 0 && n !== "Normal" && n !== "Compatible");
}

function findInvokedGStateNames(contentText: string, candidates: ReadonlySet<string>): Set<string> {
  const invoked = new Set<string>();
  if (candidates.size === 0) return invoked;
  for (const match of contentText.matchAll(/\/([^\s/<>()[\]{}%]+)\s+gs(?![A-Za-z0-9_])/g)) {
    const name = decodePdfName(match[1]!);
    if (candidates.has(name)) invoked.add(name);
  }
  return invoked;
}

function failClosedMetadata(): PagePdfMetadata {
  return {
    ambiguousUnicodes: new Set(),
    allUnicodesAmbiguous: true,
    hasBlendModes: true,
    blendModesInvoked: new Set(),
  };
}

export class PdfInspector {
  private readonly bytes: Uint8Array;
  private readonly maxPerStreamBytes: number;
  private readonly maxInspectMs: number;
  private readonly maxSteps: number;
  private readonly now: () => number;
  private readonly budget: Budget;
  private activeGuard: ExecutionGuard | undefined;
  private xrefLoaded = false;
  private xrefValid = false;
  private rootRef: PdfRef | null = null;
  private readonly xref = new Map<number, XrefEntry>();
  private readonly objStmCache = new Map<number, Map<number, string> | null>();
  private readonly cmapCache = new Map<number, CachedCMapResult>();
  private readonly pageCache = new Map<number, PagePdfMetadata>();
  private pagesRootRef: PdfRef | null = null;
  private pageTreeValidated = false;
  private pageTreeValid = false;
  private readonly pageObjectNumbers: ReadonlyArray<number> | undefined;
  private readonly pageEntries: Array<{
    readonly objNum: number;
    readonly pageDict: Map<string, string>;
    readonly inheritedResources: string | undefined;
  }> = [];
  /** Number of streams decoded; exposed for performance/regression tests. */
  decodedStreamCount = 0;

  constructor(
    bytes: Uint8Array,
    options?: {
      readonly maxPerStreamBytes?: number;
      readonly maxTotalDecodedBytes?: number;
      readonly maxInspectMs?: number;
      readonly maxSteps?: number;
      readonly now?: () => number;
      /** PDFium's object number for each page index; the walked page tree must match it exactly. */
      readonly pageObjectNumbers?: ReadonlyArray<number>;
    },
  ) {
    this.bytes = bytes;
    this.maxPerStreamBytes = options?.maxPerStreamBytes ?? MAX_METADATA_STREAM_DECODED_BYTES;
    this.maxInspectMs = options?.maxInspectMs ?? DEFAULT_MAX_INSPECT_MS;
    this.maxSteps = options?.maxSteps ?? DEFAULT_MAX_INSPECT_STEPS;
    this.now = options?.now ?? (() => performance.now());
    this.pageObjectNumbers = options?.pageObjectNumbers;
    this.budget = { remaining: options?.maxTotalDecodedBytes ?? MAX_TOTAL_DECODED_BYTES };
  }

  private ensureXref(): boolean {
    if (this.xrefLoaded) return this.xrefValid;
    this.xrefLoaded = true;

    const tailStart = Math.max(0, this.bytes.length - 4096);
    const startXrefPos = lastIndexOfAscii(this.bytes, "startxref", this.bytes.length, tailStart);
    if (startXrefPos === -1) {
      return false;
    }
    const tailText = bytesToLatin1(this.bytes, startXrefPos, this.bytes.length);
    const m = /^startxref\s+(\d+)/.exec(tailText);
    if (!m) return false;
    const firstOffset = Number.parseInt(m[1]!, 10);
    if (!Number.isSafeInteger(firstOffset) || firstOffset < 0 || firstOffset >= this.bytes.length) {
      return false;
    }

    const visitedOffsets = new Set<number>();
    const queue: number[] = [firstOffset];
    while (queue.length > 0) {
      if (!tickGuard(this.activeGuard, 1)) return false;
      const offset = queue.shift()!;
      if (visitedOffsets.has(offset) || offset < 0 || offset >= this.bytes.length) continue;
      visitedOffsets.add(offset);

      const sliceEnd = Math.min(this.bytes.length, offset + 32);
      const head = bytesToLatin1(this.bytes, offset, sliceEnd).trimStart();
      if (head.startsWith("xref")) {
        const prev = this.parseClassicXref(offset);
        if (prev.prevOffset !== null) queue.push(prev.prevOffset);
        if (prev.xrefStmOffset !== null) queue.push(prev.xrefStmOffset);
      } else {
        const prev = this.parseXrefStream(offset);
        if (prev !== null) queue.push(prev);
      }
    }

    this.xrefValid = !this.activeGuard?.exceeded && this.rootRef !== null && this.xref.size > 0;
    return this.xrefValid;
  }

  private parseClassicXref(offset: number): {
    prevOffset: number | null;
    xrefStmOffset: number | null;
  } {
    const trailerPos = indexOfAscii(
      this.bytes,
      "trailer",
      offset,
      Math.min(this.bytes.length, offset + MAX_TOTAL_DECODED_BYTES),
    );
    if (trailerPos === -1) return { prevOffset: null, xrefStmOffset: null };

    const tableText = bytesToLatin1(this.bytes, offset, trailerPos);
    const lines = tableText.split(/\r\n|\r|\n/);
    let lineIdx = 0;
    while (lineIdx < lines.length && !lines[lineIdx]!.trim().startsWith("xref")) lineIdx += 1;
    lineIdx += 1;

    while (lineIdx < lines.length) {
      if (!tickGuard(this.activeGuard, 1)) return { prevOffset: null, xrefStmOffset: null };
      const header = lines[lineIdx]!.trim();
      lineIdx += 1;
      if (!header) continue;
      const hm = /^(\d+)\s+(\d+)$/.exec(header);
      if (!hm) break;
      const startObj = Number.parseInt(hm[1]!, 10);
      const count = Number.parseInt(hm[2]!, 10);
      for (let k = 0; k < count && lineIdx < lines.length; k++, lineIdx++) {
        if ((k & 255) === 0 && !tickGuard(this.activeGuard, 1)) {
          return { prevOffset: null, xrefStmOffset: null };
        }
        const row = lines[lineIdx]!.trim();
        const rm = /^(\d{10})\s+(\d{5})\s+([nf])$/.exec(row);
        if (!rm || rm[3] !== "n") continue;
        const objNum = startObj + k;
        if (!this.xref.has(objNum)) {
          this.xref.set(objNum, {
            kind: "uncompressed",
            offsetOrObjStm: Number.parseInt(rm[1]!, 10),
            indexInObjStm: 0,
          });
        }
      }
    }

    const trailerWindow = bytesToLatin1(
      this.bytes,
      trailerPos,
      Math.min(this.bytes.length, trailerPos + 8192),
    );
    const trailerDict = extractBalancedDict(trailerWindow, 0);
    if (!trailerDict) return { prevOffset: null, xrefStmOffset: null };
    const entries = parseDictEntries(trailerDict.dict);
    if (!this.rootRef) this.rootRef = parseRef(entries.get("Root"));
    return {
      prevOffset: parseIntValue(entries.get("Prev")),
      xrefStmOffset: parseIntValue(entries.get("XRefStm")),
    };
  }

  private parseXrefStream(offset: number): number | null {
    const streamObj = this.readStreamAtOffset(offset);
    if (!streamObj) return null;
    const entries = parseDictEntries(streamObj.dictText);
    if (decodePdfName(entries.get("Type") ?? "") !== "XRef") return null;
    if (!this.rootRef) this.rootRef = parseRef(entries.get("Root"));

    const wRaw = entries.get("W");
    if (!wRaw) return parseIntValue(entries.get("Prev"));
    const wItems = parseArrayItems(wRaw).map((v) => parseIntValue(v) ?? 0);
    if (wItems.length !== 3) return parseIntValue(entries.get("Prev"));
    const [w1, w2, w3] = wItems as [number, number, number];
    if (w1 < 0 || w2 < 0 || w3 < 0 || w1 > 8 || w2 > 8 || w3 > 8) return null;
    const rowLen = w1 + w2 + w3;
    if (rowLen <= 0) return parseIntValue(entries.get("Prev"));

    const decoded = decodePdfStreamBytes(
      streamObj.rawBytes,
      entries,
      MAX_STRUCTURAL_STREAM_DECODED_BYTES,
      this.budget,
      this.activeGuard,
    );
    this.decodedStreamCount += 1;
    if (!decoded.ok || !decoded.bytes) return parseIntValue(entries.get("Prev"));

    const size = parseIntValue(entries.get("Size")) ?? 0;
    const indexRaw = entries.get("Index");
    const ranges: Array<[number, number]> = [];
    if (indexRaw) {
      const nums = parseArrayItems(indexRaw).map((v) => parseIntValue(v) ?? 0);
      for (let i = 0; i + 1 < nums.length; i += 2) {
        ranges.push([nums[i]!, nums[i + 1]!]);
      }
    } else if (size > 0) {
      ranges.push([0, size]);
    }

    let pos = 0;
    for (const [startObj, count] of ranges) {
      for (let k = 0; k < count && pos + rowLen <= decoded.bytes.length; k++) {
        if ((k & 255) === 0 && !tickGuard(this.activeGuard, 1)) return null;
        const type = w1 === 0 ? 1 : readBigEndianUInt(decoded.bytes, pos, w1);
        const f2 = w2 === 0 ? 0 : readBigEndianUInt(decoded.bytes, pos + w1, w2);
        const f3 = w3 === 0 ? 0 : readBigEndianUInt(decoded.bytes, pos + w1 + w2, w3);
        pos += rowLen;
        const objNum = startObj + k;
        if (this.xref.has(objNum)) continue;
        if (type === 1) {
          this.xref.set(objNum, { kind: "uncompressed", offsetOrObjStm: f2, indexInObjStm: 0 });
        } else if (type === 2) {
          this.xref.set(objNum, { kind: "compressed", offsetOrObjStm: f2, indexInObjStm: f3 });
        }
      }
    }

    return parseIntValue(entries.get("Prev"));
  }

  private readStreamAtOffset(offset: number): PdfStream | null {
    const headerEnd = indexOfAscii(
      this.bytes,
      "stream",
      offset,
      Math.min(this.bytes.length, offset + 65536),
    );
    if (headerEnd === -1) return null;
    const headerText = bytesToLatin1(this.bytes, offset, headerEnd);
    const dict = extractBalancedDict(headerText, 0);
    if (!dict) return null;

    let dataStart = headerEnd + 6;
    if (this.bytes[dataStart] === 0x0d && this.bytes[dataStart + 1] === 0x0a) dataStart += 2;
    else if (this.bytes[dataStart] === 0x0a || this.bytes[dataStart] === 0x0d) dataStart += 1;
    else return null;

    const entries = parseDictEntries(dict.dict);
    let length = parseIntValue(entries.get("Length"));
    if (length === null) {
      const lenRef = parseRef(entries.get("Length"));
      if (lenRef) {
        const resolved = this.readObjectText(lenRef.objNum);
        length = parseIntValue(resolved ?? undefined);
      }
    }

    let dataEnd: number;
    if (length !== null && length >= 0 && dataStart + length <= this.bytes.length) {
      dataEnd = dataStart + length;
    } else {
      const endPos = indexOfAscii(
        this.bytes,
        "endstream",
        dataStart,
        Math.min(this.bytes.length, dataStart + MAX_STRUCTURAL_STREAM_DECODED_BYTES + 65536),
      );
      if (endPos === -1) return null;
      dataEnd = endPos;
      if (dataEnd > dataStart && this.bytes[dataEnd - 1] === 0x0a) dataEnd -= 1;
      if (dataEnd > dataStart && this.bytes[dataEnd - 1] === 0x0d) dataEnd -= 1;
    }

    return {
      dictText: dict.dict,
      rawBytes: this.bytes.subarray(dataStart, dataEnd),
    };
  }

  private loadObjStm(objStmNum: number): Map<number, string> | null {
    if (this.objStmCache.has(objStmNum)) return this.objStmCache.get(objStmNum) ?? null;
    this.objStmCache.set(objStmNum, null);
    const entry = this.xref.get(objStmNum);
    if (!entry || entry.kind !== "uncompressed") return null;
    const stream = this.readStreamAtOffset(entry.offsetOrObjStm);
    if (!stream) return null;
    const dict = parseDictEntries(stream.dictText);
    const n = parseIntValue(dict.get("N"));
    const first = parseIntValue(dict.get("First"));
    if (n === null || first === null || n <= 0 || first < 0) return null;

    const decoded = decodePdfStreamBytes(
      stream.rawBytes,
      dict,
      MAX_STRUCTURAL_STREAM_DECODED_BYTES,
      this.budget,
      this.activeGuard,
    );
    this.decodedStreamCount += 1;
    if (!decoded.ok || !decoded.bytes || first > decoded.bytes.length) return null;

    const headerText = bytesToLatin1(decoded.bytes, 0, first);
    const nums = headerText
      .trim()
      .split(/\s+/)
      .map((v) => Number.parseInt(v, 10));
    if (nums.length < n * 2) return null;

    const map = new Map<number, string>();
    for (let i = 0; i < n; i++) {
      if ((i & 255) === 0 && !tickGuard(this.activeGuard, 1)) return null;
      const objNum = nums[i * 2]!;
      const relOff = nums[i * 2 + 1]!;
      const start = first + relOff;
      const end = i + 1 < n ? first + nums[(i + 1) * 2 + 1]! : decoded.bytes.length;
      if (start >= first && end >= start && end <= decoded.bytes.length) {
        map.set(objNum, bytesToLatin1(decoded.bytes, start, end).trim());
      }
    }
    this.objStmCache.set(objStmNum, map);
    return map;
  }

  private readObjectText(objNum: number): string | null {
    const entry = this.xref.get(objNum);
    if (!entry) return null;
    if (entry.kind === "compressed") {
      return this.loadObjStm(entry.offsetOrObjStm)?.get(objNum) ?? null;
    }
    const objStart = indexOfAscii(
      this.bytes,
      "obj",
      entry.offsetOrObjStm,
      Math.min(this.bytes.length, entry.offsetOrObjStm + 64),
    );
    if (objStart === -1) return null;
    const bodyStart = objStart + 3;
    const endObj = indexOfAscii(
      this.bytes,
      "endobj",
      bodyStart,
      Math.min(this.bytes.length, bodyStart + 131072),
    );
    const streamPos = indexOfAscii(
      this.bytes,
      "stream",
      bodyStart,
      endObj === -1 ? Math.min(this.bytes.length, bodyStart + 65536) : endObj,
    );
    const sliceEnd =
      streamPos !== -1
        ? streamPos
        : endObj !== -1
          ? endObj
          : Math.min(this.bytes.length, bodyStart + 65536);
    return bytesToLatin1(this.bytes, bodyStart, sliceEnd).trim();
  }

  private readObjectDict(valueOrRef: string | undefined): Map<string, string> | null {
    if (!valueOrRef) return null;
    const trimmed = valueOrRef.trim();
    if (trimmed.startsWith("<<")) return parseDictEntries(trimmed);
    const ref = parseRef(trimmed);
    if (!ref) return null;
    const text = this.readObjectText(ref.objNum);
    if (!text) return null;
    const d = extractBalancedDict(text, 0);
    return d ? parseDictEntries(d.dict) : null;
  }

  /** `/Count` and `/Kids` may be indirect objects; read through one reference. */
  private resolveIndirect(value: string | undefined): string | undefined {
    const ref = parseRef(value);
    return ref ? (this.readObjectText(ref.objNum) ?? undefined) : value;
  }

  private readStreamByObjNum(objNum: number): PdfStream | null {
    const entry = this.xref.get(objNum);
    if (!entry || entry.kind !== "uncompressed") return null;
    return this.readStreamAtOffset(entry.offsetOrObjStm);
  }

  private ensurePageTree(): boolean {
    if (this.pageTreeValidated) return this.pageTreeValid;
    this.pageTreeValidated = true;

    if (!this.pagesRootRef) {
      if (!this.rootRef) return false;
      const catalog = this.readObjectDict(`${this.rootRef.objNum} ${this.rootRef.genNum} R`);
      this.pagesRootRef = parseRef(catalog?.get("Pages"));
    }
    if (!this.pagesRootRef) return false;

    const visited = new Set<number>();
    const walk = (
      ref: PdfRef,
      inheritedResources: string | undefined,
      depth: number,
    ): number | null => {
      if (depth >= 64 || !tickGuard(this.activeGuard, 1)) return null;
      if (visited.has(ref.objNum)) return null;
      visited.add(ref.objNum);

      const node = this.readObjectDict(`${ref.objNum} ${ref.genNum} R`);
      if (!node) return null;
      const nextResources = node.get("Resources") ?? inheritedResources;
      const nodeType = decodePdfName(node.get("Type") ?? "");

      if (nodeType === "Page") {
        this.pageEntries.push({
          objNum: ref.objNum,
          pageDict: node,
          inheritedResources: nextResources,
        });
        return 1;
      }
      if (nodeType !== "Pages") return null;

      const declaredCount = parseIntValue(this.resolveIndirect(node.get("Count")));
      if (declaredCount === null || declaredCount < 0) return null;
      const kidsRaw = this.resolveIndirect(node.get("Kids"));
      if (!kidsRaw) return declaredCount === 0 ? 0 : null;
      const kids = parseArrayItems(kidsRaw);
      let leafTotal = 0;
      for (const kidStr of kids) {
        if (!tickGuard(this.activeGuard, 1)) return null;
        const kidRef = parseRef(kidStr);
        if (!kidRef) return null;
        const subCount = walk(kidRef, nextResources, depth + 1);
        if (subCount === null) return null;
        leafTotal += subCount;
      }
      return leafTotal === declaredCount ? leafTotal : null;
    };

    const total = walk(this.pagesRootRef, undefined, 0);
    const expected = this.pageObjectNumbers;
    this.pageTreeValid =
      total !== null &&
      !this.activeGuard?.exceeded &&
      (expected === undefined ||
        (expected.length === this.pageEntries.length &&
          this.pageEntries.every((entry, index) => entry.objNum === expected[index])));
    return this.pageTreeValid;
  }

  private resolvePageDict(pageIndex: number): {
    readonly pageDict: Map<string, string>;
    readonly inheritedResources: string | undefined;
  } | null {
    if (!this.ensurePageTree()) return null;
    if (pageIndex < 0 || pageIndex >= this.pageEntries.length) return null;
    return this.pageEntries[pageIndex] ?? null;
  }

  private resolveStreamDecodeParms(dict: Map<string, string>): Map<string, string> {
    const parmsRaw = dict.get("DecodeParms")?.trim();
    if (!parmsRaw) return dict;
    const ref = parseRef(parmsRaw);
    if (!ref) return dict;
    const resolvedText = this.readObjectText(ref.objNum);
    if (!resolvedText) return dict;
    const next = new Map(dict);
    next.set("DecodeParms", resolvedText);
    return next;
  }

  private resolveContentRefs(contentsRaw: string | undefined): PdfRef[] {
    const refs: PdfRef[] = [];
    if (!contentsRaw) return refs;
    const trimmed = contentsRaw.trim();
    if (trimmed.startsWith("[")) {
      for (const item of parseArrayItems(trimmed)) {
        const ref = parseRef(item);
        if (ref) refs.push(ref);
      }
      return refs;
    }
    const ref = parseRef(trimmed);
    if (!ref) return refs;
    const objText = this.readObjectText(ref.objNum);
    if (objText?.trim().startsWith("[")) {
      for (const item of parseArrayItems(objText)) {
        const inner = parseRef(item);
        if (inner) refs.push(inner);
      }
      return refs;
    }
    refs.push(ref);
    return refs;
  }

  private inspectToUnicodeStream(objNum: number): CachedCMapResult {
    const cached = this.cmapCache.get(objNum);
    if (cached) return cached;
    const stream = this.readStreamByObjNum(objNum);
    if (!stream) {
      const failed: CachedCMapResult = { ambiguous: new Set(), failed: true };
      this.cmapCache.set(objNum, failed);
      return failed;
    }
    const dict = this.resolveStreamDecodeParms(parseDictEntries(stream.dictText));
    const decoded = decodePdfStreamBytes(
      stream.rawBytes,
      dict,
      this.maxPerStreamBytes,
      this.budget,
      this.activeGuard,
    );
    this.decodedStreamCount += 1;
    if (!decoded.ok || !decoded.bytes) {
      const failed: CachedCMapResult = { ambiguous: new Set(), failed: true };
      this.cmapCache.set(objNum, failed);
      return failed;
    }
    const ambiguous = new Set<number>();
    const completed = collectCMapCollisions(
      bytesToLatin1(decoded.bytes),
      ambiguous,
      this.activeGuard,
    );
    const result: CachedCMapResult = { ambiguous, failed: !completed };
    this.cmapCache.set(objNum, result);
    return result;
  }

  private checkBlendInvocationsInStreams(
    streamRefs: ReadonlyArray<PdfRef>,
    blendGStateNames: ReadonlySet<string>,
  ): { readonly invoked: Set<string>; readonly exceededBudget: boolean } {
    const invoked = new Set<string>();
    if (blendGStateNames.size === 0) return { invoked, exceededBudget: false };
    for (const ref of streamRefs) {
      if (!tickGuard(this.activeGuard, 1)) return { invoked, exceededBudget: true };
      const stream = this.readStreamByObjNum(ref.objNum);
      if (!stream) return { invoked, exceededBudget: true };
      const dict = this.resolveStreamDecodeParms(parseDictEntries(stream.dictText));
      const decoded = decodePdfStreamBytes(
        stream.rawBytes,
        dict,
        this.maxPerStreamBytes,
        this.budget,
        this.activeGuard,
      );
      this.decodedStreamCount += 1;
      if (!decoded.ok || !decoded.bytes) {
        return { invoked, exceededBudget: true };
      }
      const found = findInvokedGStateNames(bytesToLatin1(decoded.bytes), blendGStateNames);
      for (const name of found) invoked.add(name);
    }
    return { invoked, exceededBudget: false };
  }

  inspectPage(pageIndex: number): PagePdfMetadata {
    const cached = this.pageCache.get(pageIndex);
    if (cached) return cached;

    const guard: ExecutionGuard = {
      steps: 0,
      maxSteps: this.maxSteps,
      deadlineAt: this.now() + this.maxInspectMs,
      now: this.now,
      exceeded: false,
    };
    this.activeGuard = guard;

    try {
      if (!this.ensureXref() || guard.exceeded) {
        const closed = failClosedMetadata();
        this.pageCache.set(pageIndex, closed);
        return closed;
      }

      const resolved = this.resolvePageDict(pageIndex);
      if (!resolved || guard.exceeded) {
        const closed = failClosedMetadata();
        this.pageCache.set(pageIndex, closed);
        return closed;
      }

      const ambiguousUnicodes = new Set<number>();
      let allUnicodesAmbiguous = false;
      const blendModesInvoked = new Set<string>();
      let hasBlendModes = false;
      const visitedXObjects = new Set<number>();

      const inspectResources = (
        resourcesVal: string | undefined,
        ownerContentRefs: ReadonlyArray<PdfRef>,
        depth: number,
      ): void => {
        if (!resourcesVal || resourcesVal.trim() === "null") return;
        if (!tickGuard(guard, 1) || depth > 8) {
          allUnicodesAmbiguous = true;
          hasBlendModes = true;
          return;
        }
        const resDict = this.readObjectDict(resourcesVal);
        if (!resDict) {
          allUnicodesAmbiguous = true;
          hasBlendModes = true;
          return;
        }

        // 1. Inspect ONLY /ToUnicode streams referenced by fonts in this page's /Resources.
        const fontValRaw = resDict.get("Font");
        if (fontValRaw && fontValRaw.trim() !== "null") {
          const fontDict = this.readObjectDict(fontValRaw);
          if (!fontDict) {
            allUnicodesAmbiguous = true;
          } else {
            for (const fontVal of fontDict.values()) {
              if (!tickGuard(guard, 1)) {
                allUnicodesAmbiguous = true;
                hasBlendModes = true;
                return;
              }
              const fDict = this.readObjectDict(fontVal);
              if (!fDict) {
                allUnicodesAmbiguous = true;
                continue;
              }
              const toUnicodeVal = fDict.get("ToUnicode");
              if (!toUnicodeVal || toUnicodeVal.trim() === "null") continue;
              const toUnicodeRef = parseRef(toUnicodeVal);
              if (!toUnicodeRef) {
                allUnicodesAmbiguous = true;
                continue;
              }
              const cmapResult = this.inspectToUnicodeStream(toUnicodeRef.objNum);
              if (cmapResult.failed) {
                allUnicodesAmbiguous = true;
              } else {
                for (const cp of cmapResult.ambiguous) ambiguousUnicodes.add(cp);
              }
            }
          }
        }

        // 2. Inspect /ExtGState for non-Normal /BM. Only decode owner content streams if a
        //    non-Normal /BM ExtGState is actually present in /Resources.
        const gsValRaw = resDict.get("ExtGState");
        if (gsValRaw && gsValRaw.trim() !== "null") {
          const gsDict = this.readObjectDict(gsValRaw);
          if (!gsDict) {
            hasBlendModes = true;
          } else {
            const candidateBlendNames = new Set<string>();
            for (const [gsName, gsVal] of gsDict.entries()) {
              if (!tickGuard(guard, 1)) {
                allUnicodesAmbiguous = true;
                hasBlendModes = true;
                return;
              }
              const entryDict = this.readObjectDict(gsVal);
              if (!entryDict) {
                hasBlendModes = true;
                continue;
              }
              const bmVal = entryDict.get("BM");
              if (bmVal && isNonNormalBlendModeValue(bmVal)) {
                candidateBlendNames.add(gsName);
              }
            }
            if (candidateBlendNames.size > 0) {
              const checked = this.checkBlendInvocationsInStreams(
                ownerContentRefs,
                candidateBlendNames,
              );
              if (checked.exceededBudget || checked.invoked.size > 0) {
                hasBlendModes = true;
                for (const name of checked.invoked) blendModesInvoked.add(name);
              }
            }
          }
        }

        // 3. Recurse into Form XObjects (never Image XObjects).
        const xobjValRaw = resDict.get("XObject");
        if (xobjValRaw && xobjValRaw.trim() !== "null") {
          const xobjDict = this.readObjectDict(xobjValRaw);
          if (!xobjDict) {
            allUnicodesAmbiguous = true;
            hasBlendModes = true;
          } else {
            for (const xobjVal of xobjDict.values()) {
              if (!tickGuard(guard, 1)) {
                allUnicodesAmbiguous = true;
                hasBlendModes = true;
                return;
              }
              const xRef = parseRef(xobjVal);
              if (!xRef || visitedXObjects.has(xRef.objNum)) continue;
              visitedXObjects.add(xRef.objNum);
              const xDict = this.readObjectDict(xobjVal);
              if (!xDict) {
                allUnicodesAmbiguous = true;
                hasBlendModes = true;
                continue;
              }
              if (decodePdfName(xDict.get("Subtype") ?? "") !== "Form") continue;
              inspectResources(xDict.get("Resources"), [xRef], depth + 1);
            }
          }
        }
      };

      const contentRefs = this.resolveContentRefs(resolved.pageDict.get("Contents"));

      inspectResources(
        resolved.pageDict.get("Resources") ?? resolved.inheritedResources,
        contentRefs,
        0,
      );

      if (guard.exceeded) {
        const closed = failClosedMetadata();
        this.pageCache.set(pageIndex, closed);
        return closed;
      }

      const metadata: PagePdfMetadata = {
        ambiguousUnicodes,
        allUnicodesAmbiguous,
        hasBlendModes,
        blendModesInvoked,
      };
      this.pageCache.set(pageIndex, metadata);
      return metadata;
    } finally {
      this.activeGuard = undefined;
    }
  }
}
