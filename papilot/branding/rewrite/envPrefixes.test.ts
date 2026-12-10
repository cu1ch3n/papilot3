// @effect-diagnostics nodeBuiltinImport:off -- Reads upstream source files to brand them as the build does.
// These upstream modules build env names from a prefix at runtime, so only a scoped entry reaches
// them. Each test brands the module as the build does and runs the branded function: Papilot names
// are honored or filtered, and the upstream names no longer are.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { REPO_ROOT } from "./plugin.ts";
import { createReplacer } from "./replace.ts";

const replacer = createReplacer();

function brandedSource(repoPath: string): string {
  const source = NodeFS.readFileSync(NodePath.join(REPO_ROOT, repoPath), "utf8");
  return replacer.replace(source, repoPath);
}

function sliceFrom(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from, `${start} not found`).toBeGreaterThanOrEqual(0);
  return source.slice(from, source.indexOf(end, from) + end.length);
}

/** The argument list of the first `.filter(` call after `anchor`, by balanced parentheses. */
function filterArgumentAfter(source: string, anchor: string): string {
  const open = source.indexOf(".filter(", source.indexOf(anchor)) + ".filter".length;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "(") depth += 1;
    if (source[index] === ")") depth -= 1;
    if (depth === 0)
      return source
        .slice(open + 1, index)
        .trim()
        .replace(/,$/u, "");
  }
  throw new Error(`unbalanced .filter( after ${anchor}`);
}

function evaluate<T>(
  typescript: string,
  ...bindings: ReadonlyArray<readonly [string, unknown]>
): T {
  const javascript = NodeModule.stripTypeScriptTypes(typescript);
  const names = bindings.map(([name]) => name);
  return new Function(...names, `return (${javascript});`)(
    ...bindings.map(([, value]) => value),
  ) as T;
}

describe("prefix-built env names in the branded build", () => {
  it("reads provider probe timeouts from PAPILOT_<PROVIDER>_PROBE_TIMEOUT_MS only", () => {
    const definition = sliceFrom(
      brandedSource("packages/provider-core/src/server/snapshotProbe.ts"),
      "(\n  provider: string,",
      "\n};",
    );
    const resolve = evaluate<(provider: string, fallback: number, env: object) => number>(
      definition.slice(0, -1),
    );

    expect(resolve("codex", 4_000, { PAPILOT_CODEX_PROBE_TIMEOUT_MS: "9000" })).toBe(9_000);
    expect(resolve("codex", 4_000, { T3CODE_CODEX_PROBE_TIMEOUT_MS: "9000" })).toBe(4_000);
  });

  it("keeps PAPILOT_* server variables out of terminal sessions, but not T3CODE_*", () => {
    const definition = sliceFrom(
      brandedSource("apps/server/src/terminal/Manager.ts"),
      "function shouldExcludeTerminalEnvKey(",
      "\n}\n",
    );
    const exclude = evaluate<(key: string) => boolean>(definition, [
      "TERMINAL_ENV_BLOCKLIST",
      new Set<string>(),
    ]);

    expect(exclude("PAPILOT_PORT")).toBe(true);
    expect(exclude("papilot_thread_id")).toBe(true);
    expect(exclude("T3CODE_PORT")).toBe(false);
    expect(exclude("T3CODE_THREAD_ID")).toBe(false);
  });

  it("drops the launching thread's PAPILOT_ACP_MCP_* and PAPILOT_THREAD_ID from ACP terminals", () => {
    const keep = evaluate<(entry: readonly [string, string]) => boolean>(
      filterArgumentAfter(
        brandedSource("packages/provider-acp/src/server/clientTerminals.ts"),
        "const inheritedEnvironment",
      ),
    );

    expect(keep(["PAPILOT_ACP_MCP_AUTHORIZATION", "token"])).toBe(false);
    expect(keep(["papilot_Acp_Mcp_Endpoint", "endpoint"])).toBe(false);
    expect(keep(["PAPILOT_THREAD_ID", "thread"])).toBe(false);
    expect(keep(["T3_ACP_MCP_AUTHORIZATION", "token"])).toBe(true);
    expect(keep(["T3CODE_THREAD_ID", "thread"])).toBe(true);
    expect(keep(["HOME", "/home/user"])).toBe(true);
  });
});
