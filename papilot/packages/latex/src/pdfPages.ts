// @effect-diagnostics nodeBuiltinImport:off -- Pure Node PDF page dimension reader in @papilot/latex.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import type { PageDimensions } from "@papilot/contracts";

const DEFAULT_PAGE: PageDimensions = [612, 792];

function extractObjectStreamObjects(
  rawBuffer: Buffer,
  rawText: string,
  objects: Map<number, string>,
): void {
  const streamObjPattern = /\d+\s+0\s+obj\b([\s\S]*?)endobj/g;
  for (const match of rawText.matchAll(streamObjPattern)) {
    const body = match[1]!;
    if (!/\/Type\s*\/ObjStm\b/.test(body)) continue;
    const firstMatch = /\/First\s+(\d+)/.exec(body);
    const nMatch = /\/N\s+(\d+)/.exec(body);
    if (!firstMatch || !nMatch) continue;
    const first = Number(firstMatch[1]!);
    const count = Number(nMatch[1]!);
    const streamToken = /\bstream\r?\n/.exec(body);
    const endStreamIdx = body.lastIndexOf("endstream");
    if (!streamToken || endStreamIdx < 0) continue;
    const streamStartInFile =
      match.index + match[0].indexOf(body) + streamToken.index + streamToken[0].length;
    const streamEndInFile = match.index + match[0].indexOf(body) + endStreamIdx;
    let slice = rawBuffer.subarray(streamStartInFile, streamEndInFile);
    while (
      slice.length > 0 &&
      (slice[slice.length - 1] === 0x0a || slice[slice.length - 1] === 0x0d)
    ) {
      slice = slice.subarray(0, slice.length - 1);
    }
    let decoded: string;
    try {
      const inflated = /\/FlateDecode\b/.test(body) ? NodeZlib.inflateSync(slice) : slice;
      decoded = inflated.toString("latin1");
    } catch {
      continue;
    }
    const header = decoded.slice(0, first).trim();
    const nums = header.split(/\s+/).map(Number);
    const content = decoded.slice(first);
    for (let i = 0; i < count && i * 2 + 1 < nums.length; i++) {
      const id = nums[i * 2]!;
      const offset = nums[i * 2 + 1]!;
      const nextOffset =
        i + 1 < count && (i + 1) * 2 + 1 < nums.length ? nums[(i + 1) * 2 + 1]! : content.length;
      if (Number.isInteger(id) && Number.isInteger(offset) && offset >= 0 && nextOffset >= offset) {
        objects.set(id, content.slice(offset, nextOffset));
      }
    }
  }
}

/**
 * Extracts per-page `[width, height]` in PDF points from both classic PDF object tables
 * and PDF 1.5+ FlateDecode object streams (as produced by modern pdfTeX, XeTeX, and LuaTeX).
 */
export function readPdfPageSizes(pdfPath: string): PageDimensions[] {
  let rawBuffer: Buffer;
  try {
    rawBuffer = NodeFS.readFileSync(pdfPath);
  } catch {
    return [];
  }
  const raw = rawBuffer.toString("latin1");

  const objects = new Map<number, string>();
  const objPattern = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
  for (const match of raw.matchAll(objPattern)) {
    const id = Number(match[1]!);
    objects.set(id, match[2]!);
  }
  extractObjectStreamObjects(rawBuffer, raw, objects);

  const parseBox = (dict: string, key: "CropBox" | "MediaBox"): PageDimensions | null => {
    const m = new RegExp(
      `\\/${key}\\s*\\[\\s*(-?[\\d.]+)\\s+(-?[\\d.]+)\\s+(-?[\\d.]+)\\s+(-?[\\d.]+)\\s*\\]`,
    ).exec(dict);
    if (!m) return null;
    const width = Math.abs(Number(m[3]!) - Number(m[1]!));
    const height = Math.abs(Number(m[4]!) - Number(m[2]!));
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    return [Math.round(width * 100) / 100, Math.round(height * 100) / 100];
  };

  const resolveBox = (id: number, visited = new Set<number>()): PageDimensions | null => {
    if (visited.has(id)) return null;
    visited.add(id);
    const body = objects.get(id);
    if (!body) return null;
    const direct = parseBox(body, "CropBox") ?? parseBox(body, "MediaBox");
    if (direct) return direct;
    const parent = /\/Parent\s+(\d+)\s+0\s+R/.exec(body);
    return parent ? resolveBox(Number(parent[1]!), visited) : null;
  };

  // Walk from Root -> Pages -> Kids in exact document page order when available.
  const rootMatches = [...raw.matchAll(/\/Root\s+(\d+)\s+0\s+R/g)];
  const rootRef = rootMatches.at(-1);
  const catalog = rootRef ? objects.get(Number(rootRef[1]!)) : undefined;
  const pagesRef = catalog ? /\/Pages\s+(\d+)\s+0\s+R/.exec(catalog) : null;

  const result: PageDimensions[] = [];
  if (pagesRef) {
    const visited = new Set<number>();
    const walk = (nodeId: number, inherited: PageDimensions | null) => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      const body = objects.get(nodeId);
      if (!body) return;
      const box = parseBox(body, "CropBox") ?? parseBox(body, "MediaBox") ?? inherited;
      if (/\/Type\s*\/Pages\b/.test(body)) {
        const kidsMatch = /\/Kids\s*\[([\s\S]*?)\]/.exec(body);
        if (kidsMatch) {
          for (const kid of kidsMatch[1]!.matchAll(/(\d+)\s+0\s+R/g)) {
            walk(Number(kid[1]!), box);
          }
        }
      } else if (/\/Type\s*\/Page\b/.test(body)) {
        result.push(box ?? DEFAULT_PAGE);
      }
    };
    walk(Number(pagesRef[1]!), null);
  }

  if (result.length > 0) return result;

  // Fallback: collect every /Type /Page object directly.
  for (const [id, body] of objects) {
    if (/\/Type\s*\/Page\b(?!s)/.test(body)) {
      result.push(resolveBox(id) ?? DEFAULT_PAGE);
    }
  }
  return result;
}
