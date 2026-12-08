#!/usr/bin/env node
// Enumerates artifacts from a legacy Papilot checkout and verifies every item is mapped in docs/papilot/parity.md.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export type ArtifactCategory =
  | "server-route"
  | "engine-route"
  | "event"
  | "settings-page"
  | "preference-key"
  | "storage-key"
  | "env-var"
  | "cli"
  | "shortcut"
  | "agent-tool"
  | "skill"
  | "background-job"
  | "desktop-ipc"
  | "desktop-menu"
  | "locale"
  | "doc"
  | "test"
  | "engine-test"
  | "vscode-test"
  | "check-script";

export interface LegacyArtifact {
  readonly category: ArtifactCategory;
  readonly id: string;
  readonly source: string;
}

export interface ParityRow {
  readonly id: string;
  readonly feature: string;
  readonly disposition: string;
  readonly verifiedBy: string;
  readonly tokens: ReadonlySet<string>;
}

export interface ParityDocument {
  readonly rows: ReadonlyArray<ParityRow>;
  readonly rowTokens: ReadonlySet<string>;
  readonly infraTokens: ReadonlySet<string>;
  readonly allTokens: ReadonlySet<string>;
  readonly schemaErrors: ReadonlyArray<string>;
}

export interface ParityCheckResult {
  readonly legacyDir: string;
  readonly parityPath: string;
  readonly artifacts: ReadonlyArray<LegacyArtifact>;
  readonly gaps: ReadonlyArray<LegacyArtifact>;
  readonly gapsByCategory: Readonly<Record<string, ReadonlyArray<LegacyArtifact>>>;
  readonly schemaErrors: ReadonlyArray<string>;
  readonly rowCount: number;
}

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "_site",
  ".git",
  ".papilot",
  "release",
  "test-results",
  "assets",
]);

const HTTP_ROUTER_OBJECTS = new Set(["app", "server", "fastify", "latex", "uploads"]);

const EXTRA_PROVIDER_ENV_VARS = new Set(["ZAI_API_KEY", "ZHIPU_API_KEY", "ZCODE_SESSION_DB"]);

function walkFiles(dir: string, predicate?: (fullPath: string) => boolean): string[] {
  if (!NodeFS.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (!predicate || predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function readTextIfExists(filePath: string): string | null {
  if (!NodeFS.existsSync(filePath)) return null;
  return NodeFS.readFileSync(filePath, "utf8");
}

function toPosix(p: string): string {
  return p.split(NodePath.sep).join("/");
}

function normalizeRoutePath(rawPath: string): string {
  return rawPath.replace(/\s+/g, "").trim();
}

function extractFastifyRoutes(
  filePath: string,
  relSource: string,
  prefix: "" | "engine ",
): LegacyArtifact[] {
  const txt = readTextIfExists(filePath);
  if (!txt) return [];
  const category: ArtifactCategory = prefix ? "engine-route" : "server-route";
  const found = new Map<string, LegacyArtifact>();

  const methodRe =
    /\b([a-zA-Z_$][\w$]*)\.(get|post|put|patch|delete|all|options|head)\s*(?:<[\s\S]*?>)?\s*\(\s*(['"`])([^'"`]+)\3/g;
  for (const m of txt.matchAll(methodRe)) {
    const obj = m[1]!;
    const method = m[2]!.toUpperCase();
    const rawPath = m[4]!;
    if (!rawPath.startsWith("/")) continue;
    if (!HTTP_ROUTER_OBJECTS.has(obj)) continue;

    // Expand `for (const operation of ['clear', 'undo-clear'] ...) app.post(`/api/projects/:id/annotations/${operation}`)`
    if (rawPath.includes("${operation}")) {
      const opListMatch = txt.match(/for\s*\(\s*const\s+operation\s+of\s*\[([^\]]+)\]/);
      if (opListMatch) {
        const ops = [...opListMatch[1]!.matchAll(/['"]([^'"]+)['"]/g)].map((o) => o[1]!);
        for (const op of ops) {
          const id = `${prefix}${method} ${normalizeRoutePath(rawPath.replace("${operation}", op))}`;
          found.set(id, { category, id, source: relSource });
        }
        continue;
      }
    }
    if (rawPath.includes("${")) continue;
    const id = `${prefix}${method} ${normalizeRoutePath(rawPath)}`;
    found.set(id, { category, id, source: relSource });
  }

  // Also capture `app.route({ method: ['GET', 'POST'], url: '/review/:projectId/*' })`
  const routeObjRe =
    /\.route\s*\(\s*\{[^}]*method\s*:\s*(\[[^\]]+\]|['"][A-Z]+['"])[^}]*url\s*:\s*['"]([^'"]+)['"]/g;
  for (const m of txt.matchAll(routeObjRe)) {
    const methods = [...m[1]!.matchAll(/['"]([A-Z]+)['"]/g)].map((x) => x[1]!);
    const routePath = normalizeRoutePath(m[2]!);
    for (const method of methods) {
      const id = `${prefix}${method} ${routePath}`;
      found.set(id, { category, id, source: relSource });
    }
  }

  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractServerAndEngineRoutes(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();

  const serverFiles = walkFiles(NodePath.join(legacyDir, "src/server"), (f) =>
    /\.(ts|mjs)$/.test(f),
  );
  for (const file of serverFiles) {
    const rel = toPosix(NodePath.relative(legacyDir, file));
    for (const item of extractFastifyRoutes(file, rel, "")) {
      out.set(item.id, item);
    }
  }

  // Raw node:http local tool bridge (`POST /tools`)
  const bridgePath = NodePath.join(legacyDir, "src/server/agent-tool-bridge.ts");
  const bridgeTxt = readTextIfExists(bridgePath);
  if (bridgeTxt && /request\.url\s*!==\s*['"]\/tools['"]/.test(bridgeTxt)) {
    out.set("POST /tools", {
      category: "server-route",
      id: "POST /tools",
      source: "src/server/agent-tool-bridge.ts",
    });
  }

  const engineServer = NodePath.join(legacyDir, "engine/src/server.ts");
  for (const item of extractFastifyRoutes(engineServer, "engine/src/server.ts", "engine ")) {
    out.set(item.id, item);
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractEvents(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();

  const appTxt = readTextIfExists(NodePath.join(legacyDir, "src/server/app.ts"));
  if (appTxt) {
    for (const m of appTxt.matchAll(/event:\s*([a-zA-Z0-9_-]+)\\n/g)) {
      const id = `sse:${m[1]!}`;
      out.set(id, { category: "event", id, source: "src/server/app.ts" });
    }
    if (appTxt.includes(": heartbeat\\n\\n")) {
      out.set("sse:heartbeat", {
        category: "event",
        id: "sse:heartbeat",
        source: "src/server/app.ts",
      });
    }
  }

  const olSocketTxt = readTextIfExists(NodePath.join(legacyDir, "src/server/overleaf/socket.ts"));
  if (olSocketTxt && /new WebSocket\(/.test(olSocketTxt)) {
    out.set("ws:overleaf", {
      category: "event",
      id: "ws:overleaf",
      source: "src/server/overleaf/socket.ts",
    });
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractSettingsAndStorage(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();

  // 1. Settings pages in src/web/settings.tsx
  const settingsPath = NodePath.join(legacyDir, "src/web/settings.tsx");
  const settingsTxt = readTextIfExists(settingsPath);
  if (settingsTxt) {
    const unionMatch = settingsTxt.match(/type\s+SettingsPage\s*=([\s\S]*?);/);
    if (unionMatch) {
      for (const m of unionMatch[1]!.matchAll(/['"]([a-zA-Z0-9_-]+)['"]/g)) {
        const id = `settings:${m[1]!}`;
        out.set(id, { category: "settings-page", id, source: "src/web/settings.tsx" });
      }
    }
  }

  // 2. SQLite store.preference / setPreference keys in src/server
  const serverFiles = walkFiles(NodePath.join(legacyDir, "src/server"), (f) =>
    /\.(ts|tsx)$/.test(f),
  );
  for (const file of serverFiles) {
    const rel = toPosix(NodePath.relative(legacyDir, file));
    const txt = NodeFS.readFileSync(file, "utf8");
    for (const m of txt.matchAll(
      /\b(?:preference|setPreference|deletePreference|removePreference)\s*(?:<[^>]+>)?\s*\(\s*['"]([^'"]+)['"]/g,
    )) {
      const id = `pref:${m[1]!}`;
      if (!out.has(id)) out.set(id, { category: "preference-key", id, source: rel });
    }
  }

  // 3. Browser localStorage / browserStorage keys starting with `papilot:`
  const webFiles = [
    ...walkFiles(NodePath.join(legacyDir, "src/web"), (f) => /\.(ts|tsx)$/.test(f)),
    ...walkFiles(NodePath.join(legacyDir, "engine/src/web"), (f) => /\.(ts|tsx)$/.test(f)),
  ];
  const ipcChannels = new Set(extractDesktopIpc(legacyDir).map((i) => i.id));
  const eventNames = new Set<string>();

  for (const file of webFiles) {
    const txt = NodeFS.readFileSync(file, "utf8");
    for (const m of txt.matchAll(
      /(?:addEventListener|removeEventListener|dispatchEvent\s*\(\s*new\s+(?:Custom)?Event|type\s*:)\s*\(?\s*['"](papilot:[^'"]+)['"]/g,
    )) {
      eventNames.add(m[1]!);
    }
    for (const m of txt.matchAll(
      /(?:const|let)\s+[A-Z0-9_]*(?:EVENT|VISIBILITY)[A-Z0-9_]*\s*=\s*['"](papilot:[^'"]+)['"]/g,
    )) {
      eventNames.add(m[1]!);
    }
  }
  // Known cross-frame / internal postMessage & notification-tag literals (not storage keys)
  for (const nonStorage of [
    "papilot:test",
    "papilot:open-memory",
    "papilot:review:current",
    "papilot:review:select-source",
    "papilot:review:pdf-reader-command",
    "papilot:review:pdf-reader-state",
  ]) {
    eventNames.add(nonStorage);
  }

  const normalizeStorageKey = (raw: string): string => {
    let normalized = raw.replace(/\$\{[^}]+\}/g, "*");
    if (normalized.endsWith(":")) normalized = `${normalized}*`;
    normalized = normalized.replace(/\*+/g, "*");
    return normalized;
  };

  const storageLiteralRe = /(['"`])(papilot:[a-zA-Z0-9_:.\-${}]+)\1/g;
  for (const file of webFiles) {
    const rel = toPosix(NodePath.relative(legacyDir, file));
    const txt = NodeFS.readFileSync(file, "utf8");
    for (const m of txt.matchAll(storageLiteralRe)) {
      const raw = m[2]!;
      if (raw.startsWith("papilot://") || raw.includes(" ")) continue;
      const key = normalizeStorageKey(raw);
      if (ipcChannels.has(key) || eventNames.has(key)) continue;
      if (!out.has(key)) out.set(key, { category: "storage-key", id: key, source: rel });
    }
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractEnvVars(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();
  const dirs = ["src", "bin", "desktop", "engine/src"];
  const files = dirs.flatMap((d) =>
    walkFiles(NodePath.join(legacyDir, d), (f) => /\.(ts|tsx|mjs|cjs|cts)$/.test(f)),
  );
  const envRe =
    /process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[['"]([A-Z][A-Z0-9_]*)['"]\]|\benv\.([A-Z][A-Z0-9_]*)|\benv\[['"]([A-Z][A-Z0-9_]*)['"]\]|['"](PAPILOT_[A-Z0-9_]+)['"]/g;

  for (const file of files) {
    const rel = toPosix(NodePath.relative(legacyDir, file));
    const txt = NodeFS.readFileSync(file, "utf8");
    for (const m of txt.matchAll(envRe)) {
      const name = m[1] || m[2] || m[3] || m[4] || m[5];
      if (!name) continue;
      if (!name.startsWith("PAPILOT_") && !EXTRA_PROVIDER_ENV_VARS.has(name)) continue;
      if (!out.has(name)) out.set(name, { category: "env-var", id: name, source: rel });
    }
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractCli(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();
  const add = (id: string, source: string) => {
    if (!out.has(id)) out.set(id, { category: "cli", id, source });
  };

  const papilotCli = readTextIfExists(NodePath.join(legacyDir, "bin/papilot.mjs"));
  if (papilotCli) {
    for (const sub of ["doctor", "demo", "codex"]) {
      if (new RegExp(`['"]${sub}['"]`).test(papilotCli)) {
        add(`papilot ${sub}`, "bin/papilot.mjs");
      }
    }
    if (/service\s+install/.test(papilotCli)) add("papilot service install", "bin/papilot.mjs");
    if (/service\s+stop/.test(papilotCli)) add("papilot service stop", "bin/papilot.mjs");
    for (const m of papilotCli.matchAll(/['"](--[a-z][a-z0-9-]*)['"]/g)) {
      const flag = m[1]!;
      // Skip child-process flags like --prefix, --no-audit, --no-fund, --import, --experimental-*
      if (
        ["--port", "--data", "--version", "--help"].includes(flag) ||
        new RegExp(`arg\\s*===\\s*['"]${flag}['"]|args\\.includes\\(['"]${flag}['"]\\)`).test(
          papilotCli,
        )
      ) {
        add(flag, "bin/papilot.mjs");
      }
    }
  }

  const doctorCli = readTextIfExists(NodePath.join(legacyDir, "bin/doctor.mjs"));
  if (doctorCli) {
    const usageFlags = [...doctorCli.matchAll(/^\s*(--[a-z][a-z0-9-]*)\b/gm)].map((m) => m[1]!);
    for (const flag of usageFlags) {
      add(flag, "bin/doctor.mjs");
    }
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractShortcuts(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();
  const add = (id: string, source: string) => {
    if (!out.has(id)) out.set(id, { category: "shortcut", id, source });
  };

  // 1. PDF tool rail single-key tools
  const toolRailTxt = readTextIfExists(NodePath.join(legacyDir, "src/web/pdf-tool-rail.tsx"));
  if (toolRailTxt) {
    const m = toolRailTxt.match(/TOOL_KEYS[^=]*=\s*\{([^}]+)\}/);
    if (m) {
      for (const pair of m[1]!.matchAll(/([a-z])\s*:\s*['"]([a-z]+)['"]/g)) {
        add(`pdf-tool:${pair[1]!.toUpperCase()}=${pair[2]!}`, "src/web/pdf-tool-rail.tsx");
      }
    }
  }

  // 2. PDF view shortcuts (Find, Space pan, Escape, 0-9 stamps, B/Shift+B/[/] anchors)
  const pdfViewTxt = readTextIfExists(NodePath.join(legacyDir, "src/web/pdf-view.tsx"));
  if (pdfViewTxt) {
    if (/e\.key\.toLowerCase\(\)\s*===\s*['"]f['"]/.test(pdfViewTxt)) {
      add("Cmd/Ctrl+F", "src/web/pdf-view.tsx");
    }
    if (/event\.key\s*===\s*['"] ['"]/.test(pdfViewTxt)) {
      add("pdf:Space", "src/web/pdf-view.tsx");
    }
    if (/\/?\^\[0-9\]\$/.test(pdfViewTxt)) {
      add("pdf:0-9", "src/web/pdf-view.tsx");
    }
    if (/key\s*===\s*['"]b['"]/.test(pdfViewTxt)) {
      add("pdf:B", "src/web/pdf-view.tsx");
      add("pdf:Shift+B", "src/web/pdf-view.tsx");
    }
    if (/key\s*===\s*['"]\[['"]/.test(pdfViewTxt)) {
      add("pdf:[", "src/web/pdf-view.tsx");
      add("pdf:]", "src/web/pdf-view.tsx");
    }
  }

  // 3. Note undo / redo
  const noteUndoTxt = readTextIfExists(NodePath.join(legacyDir, "src/web/use-note-undo.ts"));
  if (noteUndoTxt) {
    if (/key\s*===\s*['"]z['"]/.test(noteUndoTxt)) {
      add("Cmd/Ctrl+Z", "src/web/use-note-undo.ts");
      add("Cmd/Ctrl+Shift+Z", "src/web/use-note-undo.ts");
    }
    if (/key\s*===\s*['"]y['"]/.test(noteUndoTxt)) {
      add("Ctrl+Y", "src/web/use-note-undo.ts");
    }
  }

  // 4. Review viewer customizable shortcuts
  const reviewShortcutsTxt = readTextIfExists(
    NodePath.join(legacyDir, "engine/src/web/shortcuts.ts"),
  );
  if (reviewShortcutsTxt) {
    const m = reviewShortcutsTxt.match(/export const defaults\s*=\s*\{([\s\S]*?)\};/);
    if (m) {
      for (const pair of m[1]!.matchAll(/([a-z]+)\s*:\s*\[([^\]]+)\]/g)) {
        const action = pair[1]!;
        const keys = [...pair[2]!.matchAll(/['"]([^'"]+)['"]/g)].map((k) => k[1]!);
        add(`review:${action}(${keys.join("/")})`, "engine/src/web/shortcuts.ts");
      }
    }
  }

  // 5. Global workspace shortcuts in src/web/main.tsx
  const mainTxt = readTextIfExists(NodePath.join(legacyDir, "src/web/main.tsx"));
  if (mainTxt) {
    if (/event\.key\.toLowerCase\(\)\s*===\s*['"]k['"]/.test(mainTxt)) {
      add("Cmd/Ctrl+K", "src/web/main.tsx");
    }
    if (/event\.key\.toLowerCase\(\)\s*===\s*['"]o['"]/.test(mainTxt)) {
      add("Cmd/Ctrl+Shift+O", "src/web/main.tsx");
    }
    if (/event\.code\s*===\s*['"]KeyN['"]/.test(mainTxt)) {
      add("Alt+N", "src/web/main.tsx");
    }
  }

  // 6. Workspace quick-switcher
  const switchTxt = readTextIfExists(NodePath.join(legacyDir, "src/web/workspace-switch.ts"));
  if (switchTxt && /Backquote/.test(switchTxt)) {
    add("Ctrl+`", "src/web/workspace-switch.ts");
  }

  // 7. CodeMirror LaTeX editor keymap
  const cmTxt = readTextIfExists(NodePath.join(legacyDir, "src/web/source-codemirror.ts"));
  if (cmTxt) {
    for (const m of cmTxt.matchAll(/\{\s*key:\s*['"]([^'"]+)['"]/g)) {
      add(`editor:${m[1]!}`, "src/web/source-codemirror.ts");
    }
  }

  // 8. Electron menu accelerators in desktop/main.ts
  const desktopMainTxt = readTextIfExists(NodePath.join(legacyDir, "desktop/main.ts"));
  if (desktopMainTxt) {
    for (const m of desktopMainTxt.matchAll(/accelerator:\s*['"]([^'"]+)['"]/g)) {
      add(`menu:${m[1]!}`, "desktop/main.ts");
    }
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractAgentToolsAndSkills(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();

  const paperToolsTxt = readTextIfExists(NodePath.join(legacyDir, "src/server/paper-tools.ts"));
  if (paperToolsTxt) {
    for (const m of paperToolsTxt.matchAll(/name:\s*['"]([a-z][a-z0-9_]+)['"]/g)) {
      const id = `mcp:${m[1]!}`;
      out.set(id, { category: "agent-tool", id, source: "src/server/paper-tools.ts" });
    }
  }

  const writerToolsTxt = readTextIfExists(NodePath.join(legacyDir, "src/server/writer/tools.ts"));
  if (writerToolsTxt) {
    for (const m of writerToolsTxt.matchAll(/name:\s*['"]([a-z][a-z0-9_]+)['"]/g)) {
      const id = `writer:${m[1]!}`;
      out.set(id, { category: "agent-tool", id, source: "src/server/writer/tools.ts" });
    }
  }

  const skillsDir = NodePath.join(legacyDir, "skills");
  if (NodeFS.existsSync(skillsDir)) {
    for (const entry of NodeFS.readdirSync(skillsDir).sort()) {
      if (!entry.endsWith(".md")) continue;
      const id = `skills/${entry}`;
      out.set(id, { category: "skill", id, source: id });
    }
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractBackgroundJobs(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();
  const dirs = ["src/server", "engine/src"];
  const files = dirs.flatMap((d) =>
    walkFiles(NodePath.join(legacyDir, d), (f) => /\.(ts|mjs)$/.test(f)),
  );

  for (const file of files) {
    const rel = toPosix(NodePath.relative(legacyDir, file));
    const txt = NodeFS.readFileSync(file, "utf8");
    for (const m of txt.matchAll(/new Worker\(\s*new URL\(\s*['"]\.\/([^'"]+)['"]/g)) {
      const id = `worker:${m[1]!}`;
      out.set(id, { category: "background-job", id, source: rel });
    }
    if (/\bsetInterval\s*\(/.test(txt)) {
      const id = `interval:${rel}`;
      out.set(id, { category: "background-job", id, source: rel });
    }
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractDesktopIpc(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();
  const files = walkFiles(NodePath.join(legacyDir, "desktop"), (f) => /\.(ts|cts|mjs)$/.test(f));

  for (const file of files) {
    const rel = toPosix(NodePath.relative(legacyDir, file));
    const txt = NodeFS.readFileSync(file, "utf8");
    for (const m of txt.matchAll(
      /(?:ipcMain\.(?:handle|on)|ipcRenderer\.(?:invoke|send|on)|webContents\.send)\s*\(\s*['"](papilot:[^'"]+)['"]/g,
    )) {
      const id = m[1]!;
      if (!out.has(id)) out.set(id, { category: "desktop-ipc", id, source: rel });
    }
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractDesktopMenus(legacyDir: string): LegacyArtifact[] {
  const out = new Map<string, LegacyArtifact>();
  const desktopMainTxt = readTextIfExists(NodePath.join(legacyDir, "desktop/main.ts"));
  if (!desktopMainTxt) return [];
  const menuStart = desktopMainTxt.indexOf("Menu.buildFromTemplate");
  if (menuStart === -1) return [];
  const menuBlock = desktopMainTxt.slice(menuStart, menuStart + 3500);
  for (const m of menuBlock.matchAll(/id:\s*['"]([a-z0-9-]+)['"]/g)) {
    const id = `menu-id:${m[1]!}`;
    out.set(id, { category: "desktop-menu", id, source: "desktop/main.ts" });
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractLocales(legacyDir: string): LegacyArtifact[] {
  const languagesPath = NodePath.join(legacyDir, "i18n/languages.json");
  const txt = readTextIfExists(languagesPath);
  if (!txt) return [];
  const parsed = JSON.parse(txt) as Record<string, string>;
  return Object.keys(parsed)
    .sort()
    .map((code) => ({
      category: "locale" as const,
      id: `locale:${code}`,
      source: "i18n/languages.json",
    }));
}

function extractDocs(legacyDir: string): LegacyArtifact[] {
  const out: LegacyArtifact[] = [];
  const docsDir = NodePath.join(legacyDir, "docs");
  if (!NodeFS.existsSync(docsDir)) return out;

  for (const entry of NodeFS.readdirSync(docsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      const rel = `docs/${entry.name}`;
      out.push({ category: "doc", id: rel, source: rel });
    }
  }

  const guideDir = NodePath.join(docsDir, "guide");
  if (NodeFS.existsSync(guideDir)) {
    for (const entry of NodeFS.readdirSync(guideDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        const rel = `docs/guide/${entry.name}`;
        out.push({ category: "doc", id: rel, source: rel });
      }
    }
  }

  return out;
}

function extractTestsAndChecks(legacyDir: string): LegacyArtifact[] {
  const out: LegacyArtifact[] = [];

  // tests/*.test.ts
  const testsDir = NodePath.join(legacyDir, "tests");
  if (NodeFS.existsSync(testsDir)) {
    for (const name of NodeFS.readdirSync(testsDir).sort()) {
      if (name.endsWith(".test.ts")) {
        const id = `tests/${name}`;
        out.push({ category: "test", id, source: id });
      }
    }
  }

  // scripts/check-* and scripts/*-check.*
  const scriptsDir = NodePath.join(legacyDir, "scripts");
  if (NodeFS.existsSync(scriptsDir)) {
    for (const name of NodeFS.readdirSync(scriptsDir).sort()) {
      if (name.endsWith(".d.mts")) continue;
      if (/^(?:check-|.*-check\.)/.test(name) && /\.(?:mjs|sh|ts)$/.test(name)) {
        const id = `scripts/${name}`;
        out.push({ category: "check-script", id, source: id });
      }
    }
  }

  // engine/tests/**/*.test.ts
  const engineTests = walkFiles(NodePath.join(legacyDir, "engine/tests"), (f) =>
    f.endsWith(".test.ts"),
  );
  for (const file of engineTests) {
    const id = toPosix(NodePath.relative(legacyDir, file));
    out.push({ category: "engine-test", id, source: id });
  }

  // vscode/tests/**/*.test.ts
  const vscodeTests = walkFiles(NodePath.join(legacyDir, "vscode/tests"), (f) =>
    f.endsWith(".test.ts"),
  );
  for (const file of vscodeTests) {
    const id = toPosix(NodePath.relative(legacyDir, file));
    out.push({ category: "vscode-test", id, source: id });
  }

  return out;
}

export function enumerateLegacyRepo(legacyDir: string): LegacyArtifact[] {
  const resolved = NodePath.resolve(legacyDir);
  if (!NodeFS.existsSync(resolved) || !NodeFS.statSync(resolved).isDirectory()) {
    throw new Error(`Legacy Papilot directory not found: ${resolved}`);
  }
  return [
    ...extractServerAndEngineRoutes(resolved),
    ...extractEvents(resolved),
    ...extractSettingsAndStorage(resolved),
    ...extractEnvVars(resolved),
    ...extractCli(resolved),
    ...extractShortcuts(resolved),
    ...extractAgentToolsAndSkills(resolved),
    ...extractBackgroundJobs(resolved),
    ...extractDesktopIpc(resolved),
    ...extractDesktopMenus(resolved),
    ...extractLocales(resolved),
    ...extractDocs(resolved),
    ...extractTestsAndChecks(resolved),
  ];
}

// Expands brace lists, combined HTTP methods, and engine prefixes in backticked parity tokens.
export function expandBacktickToken(rawToken: string): string[] {
  const token = rawToken.trim();
  if (!token) return [];

  // 1. Expand a single `{a,b,c}` brace group recursively
  const braceExpand = (input: string): string[] => {
    const match = input.match(/\{([^{}]+)\}/);
    if (!match) return [input];
    const parts = match[1]!.split(",").map((s) => s.trim());
    const prefix = input.slice(0, match.index!);
    const suffix = input.slice(match.index! + match[0]!.length);
    return parts.flatMap((part) => braceExpand(`${prefix}${part}${suffix}`));
  };

  // 2. Expand combined HTTP methods like `GET/POST /api/...` or `engine GET/POST /api/...`
  const methodExpand = (input: string): string[] => {
    const m = input.match(/^(engine\s+)?([A-Z]+(?:\/[A-Z]+)+)\s+(\/\S*)$/);
    if (!m) return [input];
    const eng = m[1] ? "engine " : "";
    const methods = m[2]!.split("/");
    const routePath = m[3]!;
    return methods.map((method) => `${eng}${method} ${routePath}`);
  };

  // Strip query string from route tokens (`GET /api/health?busy=1` -> also registers `GET /api/health`)
  const expanded = new Set<string>();
  for (const b of braceExpand(token)) {
    for (const item of methodExpand(b)) {
      expanded.add(item);
      const queryMatch = item.match(
        /^((?:engine\s+)?(?:GET|POST|PUT|PATCH|DELETE|ALL)\s+\/[^?\s]+)\?.*$/,
      );
      if (queryMatch) {
        expanded.add(queryMatch[1]!);
      }
    }
  }
  return [...expanded];
}

function extractBackticks(text: string): string[] {
  const tokens: string[] = [];
  // Parse CommonMark inline code spans: both `` ... `` (allowing embedded single `) and ` ... `
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let ticks = 0;
    while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
    const delim = "`".repeat(ticks);
    const start = i + ticks;
    let end = text.indexOf(delim, start);
    // For single-backtick spans, tolerate legacy \` escape inside the span
    if (ticks === 1) {
      while (end !== -1 && end > start && text[end - 1] === "\\") {
        end = text.indexOf("`", end + 1);
      }
    }
    if (end === -1) {
      i = start;
      continue;
    }
    const raw = text.slice(start, end).replace(/\\`/g, "`");
    tokens.push(...expandBacktickToken(raw));
    i = end + ticks;
  }
  return tokens;
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return [];
  const inner = trimmed.endsWith("|") ? trimmed.slice(1, -1) : trimmed.slice(1);
  const cells: string[] = [];
  let current = "";
  let codeTicks = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length && (inner[i + 1] === "|" || inner[i + 1] === "`")) {
      current += inner[i + 1]!;
      i++;
      continue;
    }
    if (ch === "`") {
      let count = 0;
      while (i + count < inner.length && inner[i + count] === "`") count++;
      current += "`".repeat(count);
      if (codeTicks === 0) {
        codeTicks = count;
      } else if (codeTicks === count) {
        codeTicks = 0;
      }
      i += count - 1;
      continue;
    }
    if (ch === "|" && codeTicks === 0) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(cells: ReadonlyArray<string>): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function normalizeDispositionCell(value: string): string {
  return value
    .trim()
    .replace(/^`([^`]+)`/, "$1")
    .trim();
}

export function isValidDisposition(value: string): boolean {
  const clean = normalizeDispositionCell(value);
  return (
    clean === "port" ||
    clean.startsWith("port ") ||
    clean === "drop?" ||
    clean.startsWith("drop? ") ||
    clean.startsWith("drop? (") ||
    clean.startsWith("drop? —") ||
    clean.startsWith("drop? -") ||
    clean.startsWith("dropped (") ||
    /^replaced-by-T3\s*\([^)]+\)/.test(clean)
  );
}

export function parseParityDocument(markdown: string): ParityDocument {
  const lines = markdown.split(/\r?\n/);
  const rows: ParityRow[] = [];
  const rowTokens = new Set<string>();
  const infraTokens = new Set<string>();
  const schemaErrors: string[] = [];
  const seenRowIds = new Set<string>();

  let sectionHeading = "";
  let currentHeaders: string[] = [];
  let inNumberedArea = false;
  let inInfraSection = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      sectionHeading = h2[1]!.trim();
      currentHeaders = [];
      inNumberedArea = /^\d+\.\s+/.test(sectionHeading);
      inInfraSection = /^Infrastructure,\s*not ported\b/i.test(sectionHeading);
      continue;
    }

    if (inInfraSection) {
      for (const tok of extractBackticks(line)) {
        infraTokens.add(tok);
      }
      continue;
    }

    if (!inNumberedArea) continue;

    if (!line.trim().startsWith("|")) {
      currentHeaders = [];
      continue;
    }

    const cells = splitMarkdownRow(line);
    if (isSeparatorRow(cells)) continue;

    if (currentHeaders.length === 0) {
      currentHeaders = cells.map((c) => c.toLowerCase());
      continue;
    }

    const id = cells[0] ?? "";
    if (!/^\d+\.\d+[a-z]?$/.test(id)) continue;

    if (seenRowIds.has(id)) {
      schemaErrors.push(`Duplicate parity row ID: ${id}`);
    }
    seenRowIds.add(id);

    const dispIdx = currentHeaders.findIndex((h) => h === "disposition");
    const verifiedIdx = currentHeaders.findIndex((h) => h === "verified by");

    const disposition = dispIdx >= 0 ? (cells[dispIdx] ?? "") : "";
    const verifiedBy = verifiedIdx >= 0 ? (cells[verifiedIdx] ?? "") : "";

    if (dispIdx === -1) {
      schemaErrors.push(`Row ${id}: missing Disposition column in section "${sectionHeading}"`);
    } else if (!isValidDisposition(disposition)) {
      schemaErrors.push(
        `Row ${id}: invalid Disposition "${disposition}" (expected port, replaced-by-T3 (...), drop?, or dropped (...))`,
      );
    }

    if (verifiedIdx === -1) {
      schemaErrors.push(`Row ${id}: missing Verified by column in section "${sectionHeading}"`);
    } else if (!verifiedBy.trim()) {
      schemaErrors.push(`Row ${id}: empty Verified by cell`);
    }

    const tokens = new Set<string>();
    for (const tok of extractBackticks(line)) {
      tokens.add(tok);
      rowTokens.add(tok);
    }

    rows.push({
      id,
      feature: cells[1] ?? "",
      disposition,
      verifiedBy,
      tokens,
    });
  }

  const allTokens = new Set<string>([...rowTokens, ...infraTokens]);
  return {
    rows,
    rowTokens,
    infraTokens,
    allTokens,
    schemaErrors,
  };
}

export function checkParityCoverage(legacyDir: string, parityPath: string): ParityCheckResult {
  const artifacts = enumerateLegacyRepo(legacyDir);
  const markdown = NodeFS.readFileSync(parityPath, "utf8");
  const doc = parseParityDocument(markdown);

  const gaps = artifacts.filter((artifact) => !doc.allTokens.has(artifact.id));
  const gapsByCategory: Record<string, LegacyArtifact[]> = {};
  for (const gap of gaps) {
    (gapsByCategory[gap.category] ??= []).push(gap);
  }

  return {
    legacyDir: NodePath.resolve(legacyDir),
    parityPath: NodePath.resolve(parityPath),
    artifacts,
    gaps,
    gapsByCategory,
    schemaErrors: doc.schemaErrors,
    rowCount: doc.rows.length,
  };
}

export function formatReport(result: ParityCheckResult): string {
  const lines: string[] = [];
  lines.push(`Legacy checkout: ${result.legacyDir}`);
  lines.push(`Parity document: ${result.parityPath} (${result.rowCount} rows)`);
  lines.push(`Enumerated artifacts: ${result.artifacts.length}`);
  lines.push(`Unmapped gaps: ${result.gaps.length}`);
  lines.push(`Schema errors: ${result.schemaErrors.length}`);

  if (result.schemaErrors.length > 0) {
    lines.push("");
    lines.push("Schema errors:");
    for (const err of result.schemaErrors) {
      lines.push(`  - ${err}`);
    }
  }

  const categories = Object.keys(result.gapsByCategory).sort();
  if (categories.length > 0) {
    lines.push("");
    lines.push("Unmapped artifacts by category:");
    for (const cat of categories) {
      const items = result.gapsByCategory[cat]!;
      lines.push(`  ${cat} (${items.length}):`);
      for (const item of items) {
        lines.push(`    - ${item.id}  (${item.source})`);
      }
    }
  }

  return lines.join("\n");
}

function parseCliArgs(argv: ReadonlyArray<string>): {
  legacyDir: string | undefined;
  parityPath: string;
  json: boolean;
} {
  const scriptDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const repoRoot = NodePath.resolve(scriptDir, "../..");
  let parityPath = NodePath.join(repoRoot, "docs/papilot/parity.md");
  let legacyDir = process.env.PAPILOT_LEGACY_DIR;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--parity" && argv[i + 1]) {
      parityPath = NodePath.resolve(argv[++i]!);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node papilot/scripts/check-parity.ts [<legacy-papilot-dir>] [--parity <path>] [--json]\n" +
          "Or set PAPILOT_LEGACY_DIR=<legacy-papilot-dir>.",
      );
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      legacyDir = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { legacyDir, parityPath, json };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectEntry) {
  try {
    const { legacyDir, parityPath, json } = parseCliArgs(process.argv.slice(2));
    if (!legacyDir) {
      console.error(
        "Missing legacy Papilot checkout path. Pass it as an argument or set PAPILOT_LEGACY_DIR.",
      );
      process.exit(2);
    }
    const result = checkParityCoverage(legacyDir, parityPath);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatReport(result));
    }
    process.exit(result.gaps.length === 0 && result.schemaErrors.length === 0 ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
