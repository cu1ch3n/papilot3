// @effect-diagnostics nodeBuiltinImport:off -- Test helper uses node:path for posix TeX input resolution.
import * as NodePath from "node:path";
import type { Clock } from "./deps.ts";
import type { Heading, Span } from "./types.ts";

export interface FakeClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function createFakeClock(initial = 1_700_000_000_000): FakeClock {
  let current = initial;
  let nextHandle = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += Math.max(0, ms);
    },
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextHandle++;
      timers.set(id, { fn, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      if (typeof handle === "number") timers.delete(handle);
    },
    yieldImmediate: async () => {
      await Promise.resolve();
    },
    advance(ms: number) {
      current += ms;
      for (const [id, timer] of Array.from(timers.entries())) {
        if (timer.at <= current) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    set(ms: number) {
      current = ms;
    },
  };
}

// Lightweight LaTeX section outline builder for tests (production wires @papilot/latex buildOutline).
export function buildTestOutline(read: (file: string) => string | null, main: string): Heading[] {
  const base = NodePath.posix.dirname(main);
  const headings: (Heading & { points: Record<string, Set<number>> })[] = [];
  const stack: (Heading & { points: Record<string, Set<number>> })[] = [];
  let sectionCount = 0;
  let subCount = 0;
  const visited = new Set<string>();

  const record = (file: string, line: number) => {
    for (const node of stack) {
      let set = node.points[file];
      if (!set) {
        set = new Set<number>();
        node.points[file] = set;
      }
      set.add(line);
    }
  };

  const resolveInput = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const joined = NodePath.posix.normalize(NodePath.posix.join(base, trimmed));
    return NodePath.posix.extname(joined) ? joined : `${joined}.tex`;
  };

  const walk = (file: string) => {
    if (visited.has(file)) return;
    const text = read(file);
    if (text == null) return;
    visited.add(file);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const sec = /^\s*\\(section|subsection)(\*)?\{([^}]*)\}/.exec(line);
      if (sec) {
        const kind = sec[1] ?? "section";
        const starred = Boolean(sec[2]);
        const title = (sec[3] ?? "").trim();
        const level = kind === "section" ? 2 : 3;
        while (stack.length && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
        let number = "";
        if (!starred) {
          if (level === 2) {
            sectionCount++;
            subCount = 0;
            number = String(sectionCount);
          } else {
            subCount++;
            number = `${sectionCount}.${subCount}`;
          }
        }
        const node: Heading & { points: Record<string, Set<number>> } = {
          id: `${file}#${kind}:${title}`,
          title,
          number,
          kind,
          level,
          file,
          line: i + 1,
          parent: stack.at(-1)?.id ?? null,
          labels: [],
          ranges: {},
          files: [],
          points: {},
        };
        headings.push(node);
        stack.push(node);
        record(file, i + 1);
        continue;
      }
      const inp = /\\(?:input|include|subfile)\s*\{([^}]+)\}/.exec(line);
      if (inp?.[1]) {
        record(file, i + 1);
        const child = resolveInput(inp[1]);
        if (child) walk(child);
        continue;
      }
      record(file, i + 1);
    }
  };

  walk(main);

  return headings.map(({ points, ...node }) => {
    const ranges: Record<string, Span[]> = {};
    for (const [file, set] of Object.entries(points)) {
      const spans: Span[] = [];
      for (const line of [...set].sort((a, b) => a - b)) {
        const last = spans.at(-1);
        if (last && line <= last[1] + 1) last[1] = line;
        else spans.push([line, line]);
      }
      ranges[file] = spans;
    }
    return { ...node, ranges, files: Object.keys(ranges).sort() };
  });
}
