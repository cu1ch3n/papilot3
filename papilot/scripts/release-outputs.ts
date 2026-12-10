// @effect-diagnostics nodeBuiltinImport:off -- Standalone reader of staged release outputs for check-identity.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export interface ReleaseEntry {
  /** `<label>/<path>`; archive members continue after `!/`, e.g. `cli/papilot.tar.gz!/papilot/client/index.html`. */
  readonly name: string;
  /** `undefined` for symlinks and archive members that only record a name. */
  readonly bytes: Buffer | undefined;
}

interface AsarNode {
  readonly files?: Readonly<Record<string, AsarNode>>;
  readonly offset?: string;
  readonly size?: number;
  readonly unpacked?: boolean;
  readonly link?: string;
}

function* asarEntries(name: string, bytes: Buffer): Generator<ReleaseEntry> {
  const headerPickleSize = bytes.readUInt32LE(4);
  const headerStringLength = bytes.readUInt32LE(12);
  const dataOffset = 8 + headerPickleSize;
  const header = JSON.parse(
    bytes.subarray(16, 16 + headerStringLength).toString("utf8"),
  ) as AsarNode;
  const stack: Array<readonly [AsarNode, string]> = [[header, ""]];
  while (stack.length > 0) {
    const [node, prefix] = stack.pop()!;
    if (node.files !== undefined) {
      for (const [child, value] of Object.entries(node.files)) {
        stack.push([value, prefix.length > 0 ? `${prefix}/${child}` : child]);
      }
      continue;
    }
    const memberName = `${name}!/${prefix}`;
    // Unpacked members live beside the archive in app.asar.unpacked, which the directory walk reads.
    if (node.unpacked === true || node.link !== undefined || node.offset === undefined) {
      yield { name: memberName, bytes: undefined };
      continue;
    }
    const start = dataOffset + Number(node.offset);
    yield { name: memberName, bytes: bytes.subarray(start, start + (node.size ?? 0)) };
  }
}

function parseOctal(field: Buffer): number {
  const text = field.toString("latin1").replace(/\0.*$/su, "").trim();
  return text.length === 0 ? 0 : Number.parseInt(text, 8);
}

function* tarEntries(name: string, bytes: Buffer): Generator<ReleaseEntry> {
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= bytes.byteLength) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseOctal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] ?? 0);
    const body = bytes.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    if (type === "x") {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(body.toString("utf8"))?.[1] ?? longName;
      continue;
    }
    if (type === "g") continue;
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/su, "");
    const shortName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/su, "");
    const memberPath = longName ?? (prefix.length > 0 ? `${prefix}/${shortName}` : shortName);
    longName = undefined;
    if (type === "5") continue;
    const regular = type === "0" || type === "\0" || type === "7";
    yield { name: `${name}!/${memberPath}`, bytes: regular ? body : undefined };
  }
}

/** Expands `.asar`, `.tar.gz` and `.tgz` entries; yields every other entry as is. */
function* expand(entry: ReleaseEntry): Generator<ReleaseEntry> {
  yield entry;
  if (entry.bytes === undefined) return;
  if (entry.name.endsWith(".asar")) {
    for (const member of asarEntries(entry.name, entry.bytes)) yield* expand(member);
  } else if (entry.name.endsWith(".tar.gz") || entry.name.endsWith(".tgz")) {
    for (const member of tarEntries(entry.name, NodeZlib.gunzipSync(entry.bytes))) {
      yield* expand(member);
    }
  }
}

/** Every file a release input ships: the directory tree or file, with archives expanded. */
export function* readReleaseEntries(label: string, inputPath: string): Generator<ReleaseEntry> {
  const stat = NodeFS.lstatSync(inputPath);
  if (!stat.isDirectory()) {
    yield* expand({
      name: `${label}/${NodePath.basename(inputPath)}`,
      bytes: NodeFS.readFileSync(inputPath),
    });
    return;
  }
  const pending = [""];
  while (pending.length > 0) {
    const relative = pending.pop()!;
    for (const child of NodeFS.readdirSync(NodePath.join(inputPath, relative), {
      withFileTypes: true,
    })) {
      const childRelative = relative.length > 0 ? `${relative}/${child.name}` : child.name;
      const name = `${label}/${childRelative}`;
      if (child.isDirectory()) {
        pending.push(childRelative);
      } else if (child.isSymbolicLink()) {
        yield { name, bytes: undefined };
      } else if (child.isFile()) {
        yield* expand({
          name,
          bytes: NodeFS.readFileSync(NodePath.join(inputPath, childRelative)),
        });
      }
    }
  }
}
