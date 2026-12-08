// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  checkParityCoverage,
  enumerateLegacyRepo,
  expandBacktickToken,
  formatReport,
  isValidDisposition,
  parseParityDocument,
} from "./check-parity.ts";

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(SCRIPT_DIR, "../..");
const SCRIPT_PATH = NodePath.join(SCRIPT_DIR, "check-parity.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = NodePath.join(root, rel);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, "utf8");
}

function createSyntheticLegacyRepo(): string {
  const dir = makeTempDir("papilot-legacy-");

  writeFile(
    dir,
    "src/server/app.ts",
    `
    app.get('/api/health', () => ({ ok: true }));
    for (const operation of ['clear', 'undo-clear'] as const) {
      app.post(\`/api/projects/:id/annotations/\${operation}\`, () => ({}));
    }
    app.route({ method: ['GET', 'POST'], url: '/review/:projectId/*', handler: async () => {} });
    const s = 'event: change\\ndata: {}\\n\\n';
    const hb = ': heartbeat\\n\\n';
    setInterval(() => {}, 15000);
    store.preference('quick-notes');
    const port = process.env.PAPILOT_PORT;
    `,
  );

  writeFile(
    dir,
    "src/server/agent-tool-bridge.ts",
    `if (request.method !== 'POST' || request.url !== '/tools') return;`,
  );

  writeFile(dir, "src/server/paper-tools.ts", `export const TOOLS = [{ name: 'paper_search' }];`);

  writeFile(
    dir,
    "src/server/writer/tools.ts",
    `export const WRITER_TOOLS = [{ name: 'paper_outline' }];`,
  );

  writeFile(
    dir,
    "src/server/pdf-reader.ts",
    `const worker = new Worker(new URL('./pdf-reader-worker.mjs', import.meta.url));`,
  );

  writeFile(
    dir,
    "src/server/overleaf/socket.ts",
    `const socket = new WebSocket('wss://overleaf.example');`,
  );

  writeFile(
    dir,
    "engine/src/server.ts",
    `
    server.get("/api/info", () => ({}));
    server.post("/api/tasks/:name/decide", () => ({}));
    `,
  );

  writeFile(dir, "src/web/settings.tsx", `type SettingsPage = 'general' | 'latex';`);

  writeFile(
    dir,
    "src/web/main.tsx",
    `
    localStorage.getItem('papilot:theme');
    localStorage.setItem(\`papilot:draft:\${id}\`, text);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {}
    `,
  );

  writeFile(
    dir,
    "src/web/pdf-tool-rail.tsx",
    `export const TOOL_KEYS = { v: 'select', t: 'note' };`,
  );

  writeFile(
    dir,
    "src/web/workspace-switch.ts",
    `export function isSwitch(e: KeyboardEvent) { return e.code === 'Backquote'; }`,
  );

  writeFile(
    dir,
    "engine/src/web/shortcuts.ts",
    `export const defaults = { accept: ['a'], next: ['j', 'ArrowRight'] };`,
  );

  writeFile(
    dir,
    "bin/papilot.mjs",
    `
    const sub = 'doctor';
    if (arg === '--port') {}
    if (arg === '--help') {}
    `,
  );

  writeFile(
    dir,
    "bin/doctor.mjs",
    `
    const help = \`
      --json   Print JSON
    \`;
    `,
  );

  writeFile(
    dir,
    "desktop/main.ts",
    `
    ipcMain.handle('papilot:choose-directory', () => null);
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { id: 'close-tab', label: 'Close Tab', accelerator: 'CmdOrCtrl+W' }
    ]));
    `,
  );

  writeFile(dir, "skills/polish.md", "# Polish\n");
  writeFile(dir, "i18n/languages.json", JSON.stringify({ en: "English", "zh-CN": "简体中文" }));
  writeFile(dir, "docs/guide/quickstart.md", "# Quickstart\n");
  writeFile(dir, "tests/projects.test.ts", "test('ok', () => {});\n");
  writeFile(dir, "tests/atomic-write.test.ts", "test('infra', () => {});\n");
  writeFile(dir, "scripts/check-papers.mjs", "console.log('ok');\n");
  writeFile(dir, "engine/tests/ts/review.test.ts", "test('ok', () => {});\n");
  writeFile(dir, "vscode/tests/extension.test.ts", "test('ok', () => {});\n");

  return dir;
}

function createMatchingParityDoc(dir: string): string {
  const parityPath = NodePath.join(dir, "parity.md");
  const content = `# Synthetic Parity

## 1. Core Features

| # | Feature | User-visible behavior | Old source files | Old routes / APIs / keys | Old tests / checks | Disposition | How | Target in papilot3 | Verified by |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1.1 | Paper loop | Ported | \`src/server/app.ts\` | \`GET /api/health?busy=1\`, \`POST /api/projects/:id/annotations/{clear,undo-clear}\`, \`engine POST /api/tasks/:name/decide\`, \`pref:quick-notes\`, \`settings:latex\`, \`pdf-tool:V=select\`, \`pdf-tool:T=note\`, \`review:accept(a)\`, \`review:next(j/ArrowRight)\`, \`mcp:paper_search\`, \`writer:paper_outline\`, \`skills/polish.md\`, \`worker:pdf-reader-worker.mjs\`, \`ws:overleaf\`, \`papilot:choose-directory\`, \`locale:en\`, \`locale:zh-CN\`, \`docs/guide/quickstart.md\`, \`papilot doctor\`, \`--json\` | \`tests/projects.test.ts\`, \`scripts/check-papers.mjs\`, \`engine/tests/ts/review.test.ts\` | \`port\` | \`new\` | \`papilot/server\` | Old: \`tests/projects.test.ts\`. Planned: \`papilot/server/test.ts\` |
| 1.2 | Replaced shell | Replaced | \`src/web/main.tsx\` | \`sse:change\`, \`settings:general\`, \`papilot:theme\`, \`papilot:draft:*\`, \`PAPILOT_PORT\`, \`--port\`, \`--help\`, \`Cmd/Ctrl+K\`, \`\`Ctrl+\` \`\`, \`menu:CmdOrCtrl+W\`, \`menu-id:close-tab\` | None | \`replaced-by-T3 (CommandPalette.tsx)\` — Replaced cleanly. | \`covered-by-T3\` | T3 core | Check in T3 |
| 1.3 | VS Code extension | Dropped | \`vscode/\` | VS Code | \`vscode/tests/extension.test.ts\` | \`drop?\` — Deferred. | \`n/a\` | None | maintainer decision |

## Infrastructure, not ported

| Item(s) | Reason |
| --- | --- |
| \`tests/atomic-write.test.ts\`, \`POST /tools\`, \`engine GET /api/info\`, \`GET/POST /review/:projectId/*\`, \`sse:heartbeat\`, \`interval:src/server/app.ts\` | Internal plumbing replaced by T3 core. |
`;
  NodeFS.writeFileSync(parityPath, content, "utf8");
  return parityPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("expandBacktickToken", () => {
  it("expands brace lists, combined HTTP methods, engine prefixes, and strips query strings", () => {
    expect(expandBacktickToken("GET/POST /api/runtime/compiler")).toEqual([
      "GET /api/runtime/compiler",
      "POST /api/runtime/compiler",
    ]);
    expect(expandBacktickToken("POST /api/memory/{add,remove}")).toEqual([
      "POST /api/memory/add",
      "POST /api/memory/remove",
    ]);
    expect(expandBacktickToken("engine GET/POST /api/tasks/:name/source")).toEqual([
      "engine GET /api/tasks/:name/source",
      "engine POST /api/tasks/:name/source",
    ]);
    expect(expandBacktickToken("GET /api/health?busy=1")).toEqual([
      "GET /api/health?busy=1",
      "GET /api/health",
    ]);
  });
});

describe("isValidDisposition", () => {
  it("accepts valid dispositions and rejects legacy status tags", () => {
    expect(isValidDisposition("`port`")).toBe(true);
    expect(isValidDisposition("port")).toBe(true);
    expect(isValidDisposition("`drop?` — Not needed.")).toBe(true);
    expect(isValidDisposition("`dropped (maintainer, 2026-12-08)` — Not needed.")).toBe(true);
    expect(isValidDisposition("dropped")).toBe(false);
    expect(isValidDisposition("`replaced-by-T3 (CommandPalette.tsx)` — Note.")).toBe(true);

    expect(isValidDisposition("`new`")).toBe(false);
    expect(isValidDisposition("`extend-T3`")).toBe(false);
    expect(isValidDisposition("`covered-by-T3`")).toBe(false);
    expect(isValidDisposition("replaced-by-T3")).toBe(false);
    expect(isValidDisposition("")).toBe(false);
  });
});

describe("parseParityDocument", () => {
  it("handles double-backtick inline code spans without shifting markdown columns", () => {
    const md = `
## 1. Shell

| # | Feature | Disposition | Verified by |
| --- | --- | --- | --- |
| 1.1 | Switcher (\`\`Ctrl+\` \`\`) | \`replaced-by-T3 (CommandPalette.tsx)\` | Check in T3 |
`;
    const parsed = parseParityDocument(md);
    expect(parsed.schemaErrors).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.tokens.has("Ctrl+`")).toBe(true);
    expect(parsed.rows[0]!.verifiedBy).toBe("Check in T3");
  });

  it("reports missing or invalid Disposition and duplicate row IDs", () => {
    const md = `
## 1. Broken

| # | Feature | Disposition | Verified by |
| --- | --- | --- | --- |
| 1.1 | One | \`new\` | test |
| 1.1 | Dup | \`port\` |  |
`;
    const parsed = parseParityDocument(md);
    expect(parsed.schemaErrors.some((e) => e.includes("invalid Disposition"))).toBe(true);
    expect(parsed.schemaErrors.some((e) => e.includes("Duplicate parity row ID: 1.1"))).toBe(true);
    expect(parsed.schemaErrors.some((e) => e.includes("empty Verified by"))).toBe(true);
  });

  it("validates the repository's own docs/papilot/parity.md with zero schema errors", () => {
    const parityPath = NodePath.join(REPO_ROOT, "docs/papilot/parity.md");
    const parsed = parseParityDocument(NodeFS.readFileSync(parityPath, "utf8"));
    expect(parsed.schemaErrors).toEqual([]);
    expect(parsed.rows.length).toBeGreaterThanOrEqual(85);
  });
});

describe("checkParityCoverage", () => {
  it("passes with zero gaps when every enumerated artifact is mapped across dispositions and infra", () => {
    const legacyDir = createSyntheticLegacyRepo();
    const outDir = makeTempDir("papilot-parity-doc-");
    const parityPath = createMatchingParityDoc(outDir);

    const artifacts = enumerateLegacyRepo(legacyDir);
    expect(artifacts.length).toBeGreaterThan(25);

    const result = checkParityCoverage(legacyDir, parityPath);
    expect(result.schemaErrors).toEqual([]);
    expect(result.gaps).toEqual([]);
  });

  it("fails and lists gaps when a route, test, check script, setting, CLI flag, or shortcut is unmapped", () => {
    const legacyDir = createSyntheticLegacyRepo();
    const outDir = makeTempDir("papilot-parity-doc-");
    const parityPath = createMatchingParityDoc(outDir);

    // Introduce one new unmapped item per key category
    writeFile(
      legacyDir,
      "src/server/new-feature.ts",
      `app.post('/api/projects/:id/unmapped-route', () => ({}));`,
    );
    writeFile(legacyDir, "tests/unmapped-feature.test.ts", "test('gap', () => {});\n");
    writeFile(legacyDir, "scripts/check-unmapped.mjs", "console.log('gap');\n");
    writeFile(legacyDir, "src/web/extra.ts", `localStorage.getItem('papilot:unmapped-setting');`);
    writeFile(legacyDir, "bin/doctor.mjs", `const help = \`\n  --json\n  --unmapped-flag\n\`;\n`);
    writeFile(
      legacyDir,
      "src/web/pdf-tool-rail.tsx",
      `export const TOOL_KEYS = { v: 'select', t: 'note', x: 'laser' };`,
    );

    const result = checkParityCoverage(legacyDir, parityPath);
    const gapIds = new Set(result.gaps.map((g) => g.id));
    expect(gapIds.has("POST /api/projects/:id/unmapped-route")).toBe(true);
    expect(gapIds.has("tests/unmapped-feature.test.ts")).toBe(true);
    expect(gapIds.has("scripts/check-unmapped.mjs")).toBe(true);
    expect(gapIds.has("papilot:unmapped-setting")).toBe(true);
    expect(gapIds.has("--unmapped-flag")).toBe(true);
    expect(gapIds.has("pdf-tool:X=laser")).toBe(true);

    const report = formatReport(result);
    expect(report).toContain("Unmapped gaps: 6");
    expect(report).toContain("POST /api/projects/:id/unmapped-route");
  });

  it("runs deterministically via CLI argument and PAPILOT_LEGACY_DIR env var", () => {
    const legacyDir = createSyntheticLegacyRepo();
    const outDir = makeTempDir("papilot-parity-doc-");
    const parityPath = createMatchingParityDoc(outDir);

    const byArg = NodeChildProcess.spawnSync(
      process.execPath,
      [SCRIPT_PATH, legacyDir, "--parity", parityPath],
      {
        encoding: "utf8",
      },
    );
    expect(byArg.status).toBe(0);
    expect(byArg.stdout).toContain("Unmapped gaps: 0");

    const byEnv = NodeChildProcess.spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--parity", parityPath],
      {
        encoding: "utf8",
        env: { ...process.env, PAPILOT_LEGACY_DIR: legacyDir },
      },
    );
    expect(byEnv.status).toBe(0);
    expect(byEnv.stdout).toContain("Unmapped gaps: 0");

    const missing = NodeChildProcess.spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--parity", parityPath],
      {
        encoding: "utf8",
        env: { ...process.env, PAPILOT_LEGACY_DIR: "" },
      },
    );
    expect(missing.status).toBe(2);
  });
});
