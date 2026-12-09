import { windowsEncoding } from "./synctex.ts";

export const LOG_WRAP = 79;
const utf8Length = (lead: number) => (lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1);
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

export interface LogLineMatch {
  readonly matched: number;
  readonly unresolved: number;
}

export interface UnwrapLogOptions {
  readonly encoding?: () => string;
  readonly match?: (line: string) => boolean | LogLineMatch;
}

function utf8CharLen(buf: Buffer, at: number): number {
  const b0 = buf[at]!;
  if (b0 < 0x80) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (at + 1 < buf.length && (buf[at + 1]! & 0xc0) === 0x80) return 2;
    return 0;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (at + 2 >= buf.length || (buf[at + 1]! & 0xc0) !== 0x80 || (buf[at + 2]! & 0xc0) !== 0x80) {
      return 0;
    }
    if (b0 === 0xe0 && buf[at + 1]! < 0xa0) return 0;
    if (b0 === 0xed && buf[at + 1]! >= 0xa0) return 0;
    return 3;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (
      at + 3 >= buf.length ||
      (buf[at + 1]! & 0xc0) !== 0x80 ||
      (buf[at + 2]! & 0xc0) !== 0x80 ||
      (buf[at + 3]! & 0xc0) !== 0x80
    ) {
      return 0;
    }
    if (b0 === 0xf0 && buf[at + 1]! < 0x90) return 0;
    if (b0 === 0xf4 && buf[at + 1]! >= 0x90) return 0;
    return 4;
  }
  return 0;
}

/** Rejoin TeX's 79-column wrapped log lines on raw bytes before decoding. */
export function unwrapLog(
  input: string | Buffer,
  options?: (() => string) | UnwrapLogOptions,
): string[] {
  const encoding = typeof options === "function" ? options : options?.encoding;
  const match = typeof options === "function" ? undefined : options?.match;
  const fromString = typeof input === "string";
  const bytes = fromString ? Buffer.from(input, "utf8") : input;
  const raw: Buffer[] = [];
  for (let start = 0, i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0x0a) continue;
    raw.push(bytes.subarray(start, i > start && bytes[i - 1] === 0x0d ? i - 1 : i));
    start = i + 1;
  }

  let legacyDecoders:
    | {
        readonly loose: InstanceType<typeof TextDecoder>;
        readonly fatal: InstanceType<typeof TextDecoder>;
      }
    | null
    | undefined;
  const getLegacy = () => {
    if (legacyDecoders !== undefined) return legacyDecoders;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect package; encoding override is injectable.
    if (!encoding && process.platform !== "win32") return (legacyDecoders = null);
    try {
      const codec = (encoding ?? windowsEncoding)();
      if (/^utf-?8$/i.test(codec)) return (legacyDecoders = null);
      return (legacyDecoders = {
        loose: new TextDecoder(codec, { fatal: false }),
        fatal: new TextDecoder(codec, { fatal: true }),
      });
    } catch {
      return (legacyDecoders = null);
    }
  };

  const evaluateMatch = (line: string): LogLineMatch => {
    const result = match!(line);
    return typeof result === "boolean"
      ? { matched: result ? 1 : 0, unresolved: result ? 0 : 1 }
      : result;
  };

  const decode = (buf: Buffer, checkMatch: boolean): string => {
    if (fromString) return buf.toString("utf8");
    let hasNonAscii = false;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i]! >= 0x80) {
        hasNonAscii = true;
        break;
      }
    }
    if (!hasNonAscii) return buf.toString("utf8");

    const runs: Array<{ readonly kind: "ascii" | "utf8" | "legacy"; readonly bytes: Buffer }> = [];
    for (let i = 0; i < buf.length;) {
      if (buf[i]! < 0x80) {
        let end = i + 1;
        while (end < buf.length && buf[end]! < 0x80) end++;
        runs.push({ kind: "ascii", bytes: buf.subarray(i, end) });
        i = end;
        continue;
      }
      let j = i;
      let validUtf8 = true;
      let hasWideUtf8 = false;
      while (j < buf.length && buf[j]! >= 0x80) {
        const len = utf8CharLen(buf, j);
        if (!len) {
          validUtf8 = false;
          break;
        }
        if (len >= 3) hasWideUtf8 = true;
        j += len;
      }
      if (validUtf8 || (j > i && hasWideUtf8)) {
        runs.push({ kind: "utf8", bytes: buf.subarray(i, j) });
        i = j;
        continue;
      }
      const legacy = getLegacy();
      let end = i;
      while (end < buf.length && buf[end]! >= 0x80) {
        if (end > i && utf8CharLen(buf, end) >= 3) break;
        if (legacy && end + 2 <= buf.length) {
          try {
            if (legacy.fatal.decode(buf.subarray(end, end + 2)).length === 1) {
              end += 2;
              continue;
            }
          } catch {
            // Single-byte legacy character or trailing byte.
          }
        }
        end++;
      }
      runs.push({ kind: "legacy", bytes: buf.subarray(i, end) });
      i = end;
    }

    const decoded: string[] = [];
    const ambiguous: number[] = [];
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!;
      if (run.kind === "ascii") {
        decoded.push(run.bytes.toString("utf8"));
      } else if (run.kind === "utf8") {
        decoded.push(utf8Fatal.decode(run.bytes));
        ambiguous.push(i);
      } else {
        const legacy = getLegacy();
        decoded.push(legacy ? legacy.loose.decode(run.bytes) : run.bytes.toString("utf8"));
      }
    }

    let best = decoded.join("");
    if (!checkMatch || !match || !ambiguous.length) return best;
    let bestScore = evaluateMatch(best);
    if (bestScore.unresolved === 0) return best;
    const legacy = getLegacy();
    if (!legacy) return best;

    const current = decoded.slice();
    const consider = (candidate: string, commit?: () => void) => {
      if (candidate === best) return false;
      const score = evaluateMatch(candidate);
      if (
        score.matched > bestScore.matched ||
        (score.matched === bestScore.matched && score.unresolved < bestScore.unresolved)
      ) {
        best = candidate;
        bestScore = score;
        commit?.();
        return true;
      }
      return false;
    };

    for (const idx of ambiguous) {
      const legacyRun = legacy.loose.decode(runs[idx]!.bytes);
      const alt = current.slice();
      alt[idx] = legacyRun;
      if (
        consider(alt.join(""), () => {
          current[idx] = legacyRun;
        }) &&
        bestScore.unresolved === 0
      ) {
        return best;
      }
      const next = runs[idx + 1];
      if (next && next.kind === "ascii" && next.bytes[0]! >= 0x40 && next.bytes[0]! <= 0x7e) {
        const merged = legacy.loose.decode(Buffer.concat([runs[idx]!.bytes, next.bytes]));
        const altMerged = current.slice();
        altMerged[idx] = merged;
        altMerged[idx + 1] = "";
        if (
          consider(altMerged.join(""), () => {
            current[idx] = merged;
            current[idx + 1] = "";
          }) &&
          bestScore.unresolved === 0
        ) {
          return best;
        }
      }
    }
    if (ambiguous.length > 1) {
      const alt = decoded.slice();
      for (const idx of ambiguous) alt[idx] = legacy.loose.decode(runs[idx]!.bytes);
      consider(alt.join(""));
    }
    if (bestScore.unresolved > 0) consider(legacy.loose.decode(buf));
    return best;
  };

  const out: string[] = [];
  let parts: Buffer[] = [];
  for (let k = 0; k < raw.length; k++) {
    const line = raw[k]!;
    const next = raw[k + 1];
    const text = decode(line, false);
    parts.push(line);
    const wrapped =
      next !== undefined &&
      (line.length === LOG_WRAP ||
        [...text].length === LOG_WRAP ||
        (line.length < LOG_WRAP &&
          next.length > 0 &&
          next[0]! >= 0xc0 &&
          line.length + utf8Length(next[0]!) > LOG_WRAP) ||
        (text.endsWith("\uFFFD") && next.toString("utf8").startsWith("\uFFFD")));
    if (!wrapped) {
      out.push(parts.length === 1 ? decode(line, true) : decode(Buffer.concat(parts), true));
      parts = [];
    }
  }
  if (parts.length) out.push(decode(Buffer.concat(parts), true));
  return out;
}
