// @effect-diagnostics nodeBuiltinImport:off -- Tests run the codemod against temp git repos.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { isRebrandTargetPath, rebrandContent, runRebrand } from "./rebrand.ts";

function makeTempRepo(): {
  readonly dir: string;
  readonly git: (...args: ReadonlyArray<string>) => string;
  readonly write: (relativePath: string, content: string) => void;
  readonly read: (relativePath: string) => string;
  readonly cleanup: () => void;
} {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-rebrand-"));
  const git = (...args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  git("init");
  return {
    dir,
    git,
    write: (relativePath, content) => {
      const fullPath = NodePath.join(dir, relativePath);
      NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
      NodeFS.writeFileSync(fullPath, content, "utf8");
    },
    read: (relativePath) => NodeFS.readFileSync(NodePath.join(dir, relativePath), "utf8"),
    cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

describe("isRebrandTargetPath", () => {
  it("scans tracked text files outside the build-branded areas, including devcontainer and skills", () => {
    expect(isRebrandTargetPath("scripts/install.sh")).toBe(true);
    expect(isRebrandTargetPath("scripts/mobile-native-client.ts")).toBe(true);
    expect(isRebrandTargetPath("apps/mobile/src/features/threads/ThreadSettingsSheet.tsx")).toBe(
      true,
    );
    expect(isRebrandTargetPath("infra/relay/src/clientConfig.ts")).toBe(true);
    expect(isRebrandTargetPath("docs/user/install.md")).toBe(true);
    expect(isRebrandTargetPath("docs/papilot/relay.md")).toBe(true);
    expect(isRebrandTargetPath("docs/papilot/architecture.md")).toBe(true);
    expect(isRebrandTargetPath("papilot/server/src/index.ts")).toBe(true);
    expect(isRebrandTargetPath(".env.example")).toBe(true);
    expect(isRebrandTargetPath("SECURITY.md")).toBe(true);
    expect(isRebrandTargetPath(".devcontainer/devcontainer.json")).toBe(true);
    expect(isRebrandTargetPath("skills/t3-workflows/SKILL.md")).toBe(true);
    expect(isRebrandTargetPath(".github/workflows/papilot-relay-deploy.yml")).toBe(true);
    expect(isRebrandTargetPath(".github/actions/eas-local-build/action.yml")).toBe(true);
    expect(isRebrandTargetPath(".github/scripts/set-mobile-version.cjs")).toBe(true);
  });

  it("excludes upstream source that Papilot builds brand at build time", () => {
    expect(isRebrandTargetPath("apps/server/src/cli/config.ts")).toBe(false);
    expect(isRebrandTargetPath("packages/shared/src/devHome.ts")).toBe(false);
    expect(isRebrandTargetPath("scripts/dev-runner.ts")).toBe(false);
    expect(isRebrandTargetPath(".agents/skills/test-t3-mobile/scripts/pair-client.sh")).toBe(false);
    expect(isRebrandTargetPath(".cursor/rules/cursor-cloud.mdc")).toBe(false);
    expect(isRebrandTargetPath("evals/mcp-tool-use/run.ts")).toBe(false);
    expect(isRebrandTargetPath("apps/mobile/src/features/threads/ThreadFeed.tsx")).toBe(false);
  });

  it("excludes .repos, vendored/generated paths, disabled upstream workflows, and hash-keyed i18n", () => {
    expect(isRebrandTargetPath(".repos/effect/README.md")).toBe(false);
    expect(isRebrandTargetPath("apps/mobile/modules/t3-terminal/Vendor/foo.h")).toBe(false);
    expect(isRebrandTargetPath("packages/effect-codex-app-server/src/_generated/a.ts")).toBe(false);
    expect(isRebrandTargetPath("pnpm-lock.yaml")).toBe(false);
    expect(isRebrandTargetPath(".github/workflows/ci.yml")).toBe(false);
    expect(isRebrandTargetPath(".github/workflows/release.yml")).toBe(false);
    expect(isRebrandTargetPath("apps/desktop/src/i18n/translations/en.json")).toBe(false);
    expect(isRebrandTargetPath("packages/shared/src/branding.ts")).toBe(false);
    expect(isRebrandTargetPath("papilot/scripts/rebrand.ts")).toBe(false);
    expect(isRebrandTargetPath("papilot/scripts/generate-install-scripts.test.ts")).toBe(false);
    expect(isRebrandTargetPath("papilot/UPSTREAM_PATCHES.md")).toBe(false);
    expect(isRebrandTargetPath("docs/papilot/development.md")).toBe(false);
  });
});

describe("rebrandContent", () => {
  it("rewrites complete env tokens and explicit marker families without matching partial identifiers", () => {
    const input = [
      'const home = process.env.T3CODE_HOME ?? "";',
      'const relay = process.env.VITE_T3CODE_RELAY_URL ?? "";',
      'const envLine = "foo\\nT3CODE_LAN=false";',
      'const crlfLine = "foo\\r\\nT3CODE_TOKEN=secret";',
      "declare const __T3CODE_BUILD_CHANNEL__: string;",
      'const probe = "__T3CODE_ENV_PATH_START__\\n/usr/bin\\n__T3CODE_ENV_PATH_END__\\n";',
      "const nested = \"'\\\\n__T3CODE_ENV_' + name + '_END__'\";",
      'const vendor = process.env.VENDOR_T3CODE_HOME ?? "";',
      'const customVite = process.env.MY_VITE_T3CODE_RELAY_URL ?? "";',
      'const other = "FOO_T3CODE_BAR";',
    ].join("\n");

    const once = rebrandContent(input);
    expect(once).toBe(
      [
        'const home = process.env.PAPILOT_HOME ?? "";',
        'const relay = process.env.VITE_PAPILOT_RELAY_URL ?? "";',
        'const envLine = "foo\\nPAPILOT_LAN=false";',
        'const crlfLine = "foo\\r\\nPAPILOT_TOKEN=secret";',
        "declare const __PAPILOT_BUILD_CHANNEL__: string;",
        'const probe = "__PAPILOT_ENV_PATH_START__\\n/usr/bin\\n__PAPILOT_ENV_PATH_END__\\n";',
        "const nested = \"'\\\\n__PAPILOT_ENV_' + name + '_END__'\";",
        'const vendor = process.env.VENDOR_T3CODE_HOME ?? "";',
        'const customVite = process.env.MY_VITE_T3CODE_RELAY_URL ?? "";',
        'const other = "FOO_T3CODE_BAR";',
      ].join("\n"),
    );
    expect(rebrandContent(once)).toBe(once);
  });

  it("rewrites live T3_ runtime/protocol env var families without touching internal T3_ constants", () => {
    const input = [
      'export const SERVICE_LAUNCHER_CONTEXT_ENV = "T3_SERVICE_LAUNCHER_CONTEXT";',
      'export const SERVICE_UNIT_ENV = "T3_BOOT_SERVICE_UNIT";',
      "const root = process.env.T3_WORKTREE_ROOT ?? process.env.T3_PROJECT_ROOT;",
      "const auth = process.env.T3_SSH_AUTH_SECRET;",
      "const repo = environment.T3_NATIVE_CLIENT_REPOSITORY;",
      "const buildMode = (yield* HostProcess.Environment).T3_NATIVE_CLIENT_BUILD;",
      "const probe = process.env.EXPO_PUBLIC_T3_BEHAVIOR_PROBE;",
      "const T3_WORKTREE_LAYOUT_VERSION = 1;",
      "const theme = T3_CHAT_THEME;",
      "const file = T3_PROJECT_FILE_NAME;",
      "const custom = process.env.MY_T3_BOOT_SERVICE_UNIT;",
    ].join("\n");

    const once = rebrandContent(input);
    expect(once).toBe(
      [
        'export const SERVICE_LAUNCHER_CONTEXT_ENV = "PAPILOT_SERVICE_LAUNCHER_CONTEXT";',
        'export const SERVICE_UNIT_ENV = "PAPILOT_BOOT_SERVICE_UNIT";',
        "const root = process.env.PAPILOT_WORKTREE_ROOT ?? process.env.PAPILOT_PROJECT_ROOT;",
        "const auth = process.env.PAPILOT_SSH_AUTH_SECRET;",
        "const repo = environment.PAPILOT_NATIVE_CLIENT_REPOSITORY;",
        "const buildMode = (yield* HostProcess.Environment).PAPILOT_NATIVE_CLIENT_BUILD;",
        "const probe = process.env.EXPO_PUBLIC_PAPILOT_BEHAVIOR_PROBE;",
        "const T3_WORKTREE_LAYOUT_VERSION = 1;",
        "const theme = T3_CHAT_THEME;",
        "const file = T3_PROJECT_FILE_NAME;",
        "const custom = process.env.MY_T3_BOOT_SERVICE_UNIT;",
      ].join("\n"),
    );
    expect(rebrandContent(once)).toBe(once);
  });

  it("never rewrites bare JS/TS identifier references even when the same name is a known env var", () => {
    const input = [
      "const T3_COLLIDE = 1;",
      "console.log(T3_COLLIDE);",
      "const doubled = T3_COLLIDE + 1;",
      "const ternary = ok ? T3_COLLIDE : 0;",
      "const envObj = ok ? {} : { T3_COLLIDE: '1' };",
      "const interp = `count=${T3_COLLIDE}`;",
      "const fromEnv = process.env.T3_COLLIDE;",
    ].join("\n");

    const once = rebrandContent(input, new Set(["T3_COLLIDE"]));
    expect(once).toBe(
      [
        "const T3_COLLIDE = 1;",
        "console.log(T3_COLLIDE);",
        "const doubled = T3_COLLIDE + 1;",
        "const ternary = ok ? T3_COLLIDE : 0;",
        "const envObj = ok ? {} : { PAPILOT_COLLIDE: '1' };",
        "const interp = `count=${T3_COLLIDE}`;",
        "const fromEnv = process.env.PAPILOT_COLLIDE;",
      ].join("\n"),
    );
    expect(rebrandContent(once, new Set(["T3_COLLIDE"]))).toBe(once);
  });

  it("handles multiline destructuring, computed const keys, optional chaining, shell expansions, Windows registry Environment values, and scoped plist EnvironmentVariables", () => {
    const multilineDestructure = [
      "const {",
      "  T3_ALPHA,",
      "  T3_BETA: beta,",
      '  T3_GAMMA = "fallback",',
      "} = process.env;",
      "console.log(T3_ALPHA, beta, T3_GAMMA);",
    ].join("\n");
    const rewrittenDestructure = rebrandContent(multilineDestructure);
    expect(rewrittenDestructure).toBe(
      [
        "const {",
        "  PAPILOT_ALPHA: T3_ALPHA,",
        "  PAPILOT_BETA: beta,",
        '  PAPILOT_GAMMA: T3_GAMMA = "fallback",',
        "} = process.env;",
        "console.log(T3_ALPHA, beta, T3_GAMMA);",
      ].join("\n"),
    );
    expect(rebrandContent(rewrittenDestructure)).toBe(rewrittenDestructure);

    const computedKey = [
      'const ENV_KEY = "T3_DYNAMIC_FLAG";',
      'const UNRELATED = "T3_NOT_AN_ENV";',
      "const value = process.env[ENV_KEY];",
    ].join("\n");
    const rewrittenComputed = rebrandContent(computedKey);
    expect(rewrittenComputed).toBe(
      [
        'const ENV_KEY = "PAPILOT_DYNAMIC_FLAG";',
        'const UNRELATED = "T3_NOT_AN_ENV";',
        "const value = process.env[ENV_KEY];",
      ].join("\n"),
    );

    const optionalChaining = [
      "const a = process.env?.T3_OPT_FLAG;",
      'const b = process.env?.["T3_OPT_BRACKET"];',
      "const c = environment?.T3_OPT_ENV;",
    ].join("\n");
    expect(rebrandContent(optionalChaining)).toBe(
      [
        "const a = process.env?.PAPILOT_OPT_FLAG;",
        'const b = process.env?.["PAPILOT_OPT_BRACKET"];',
        "const c = environment?.PAPILOT_OPT_ENV;",
      ].join("\n"),
    );

    const shellScript = [
      'PORT="${T3_PORT:-3773}"',
      'HOST="${T3_HOST:=127.0.0.1}"',
      'DEBUG="${T3_DEBUG:+1}"',
      'TOKEN="${T3_TOKEN:?missing}"',
      'echo "$T3_MODE"',
      'T3_LOCAL_ONLY="scratch"',
      'echo "${T3_LOCAL_ONLY:-fallback}"',
    ].join("\n");
    expect(rebrandContent(shellScript)).toBe(
      [
        'PORT="${PAPILOT_PORT:-3773}"',
        'HOST="${PAPILOT_HOST:=127.0.0.1}"',
        'DEBUG="${PAPILOT_DEBUG:+1}"',
        'TOKEN="${PAPILOT_TOKEN:?missing}"',
        'echo "$PAPILOT_MODE"',
        'T3_LOCAL_ONLY="scratch"',
        'echo "${T3_LOCAL_ONLY:-fallback}"',
      ].join("\n"),
    );

    const windowsRegistry = [
      '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment")',
      '$prefs = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\\Acme\\Prefs")',
      '$v = $key.GetValue("T3_WIN_HOME")',
      '$p = $prefs.GetValue("T3_PREF")',
      'reg query "HKCU\\Environment" /v T3_WIN_PORT',
      '[System.Environment]::GetEnvironmentVariable("T3_WIN_TOKEN", "User")',
    ].join("\n");
    expect(rebrandContent(windowsRegistry)).toBe(
      [
        '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment")',
        '$prefs = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\\Acme\\Prefs")',
        '$v = $key.GetValue("PAPILOT_WIN_HOME")',
        '$p = $prefs.GetValue("T3_PREF")',
        'reg query "HKCU\\Environment" /v PAPILOT_WIN_PORT',
        '[System.Environment]::GetEnvironmentVariable("PAPILOT_WIN_TOKEN", "User")',
      ].join("\n"),
    );

    const launchdPlist = [
      "<dict>",
      "  <key>Label</key><string>ai.papilot.server</string>",
      "  <key>T3_CUSTOM_PREF</key><true/>",
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      "    <key>T3_BOOT_SERVICE_UNIT</key>",
      "    <string>ai.papilot.server</string>",
      "  </dict>",
      "  <key>T3_AFTER_ENV_PREF</key><string>keep</string>",
      "</dict>",
    ].join("\n");
    expect(rebrandContent(launchdPlist, new Set(["T3_CUSTOM_PREF"]))).toBe(
      [
        "<dict>",
        "  <key>Label</key><string>ai.papilot.server</string>",
        "  <key>T3_CUSTOM_PREF</key><true/>",
        "  <key>EnvironmentVariables</key>",
        "  <dict>",
        "    <key>PAPILOT_BOOT_SERVICE_UNIT</key>",
        "    <string>ai.papilot.server</string>",
        "  </dict>",
        "  <key>T3_AFTER_ENV_PREF</key><string>keep</string>",
        "</dict>",
      ].join("\n"),
    );
  });
});

describe("runRebrand", () => {
  it("supports --check mode without mutating files, skips build-branded source, and is idempotent", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/server/src/example.ts", "export const home = process.env.T3CODE_HOME;\n");
      repo.write(".devcontainer/devcontainer.json", '{"remoteEnv":{"T3CODE_HOME":"/tmp"}}\n');
      repo.write(
        "evals/mcp-tool-use/run.ts",
        "const url = process.env.T3CODE_EVAL_ANTHROPIC_URL;\n",
      );
      repo.write(
        ".env.example",
        "T3CODE_PORT=3773\nT3CODE_HOST=127.0.0.1\nVENDOR_T3CODE_HOME=keep\n",
      );
      repo.write(".github/workflows/ci.yml", "env:\n  T3CODE_PORT: 3773\n");
      repo.write(".github/workflows/papilot-relay-deploy.yml", "env:\n  T3CODE_RELAY_URL: x\n");
      repo.write(".repos/upstream/sample.ts", "export const x = process.env.T3CODE_HOME;\n");
      repo.git("add", "-A");
      repo.git("commit", "-m", "initial");

      // Check mode reports pending rewrites without changing files on disk.
      const before = runRebrand({ cwd: repo.dir, check: true });
      expect(before.changedFiles).toEqual([
        { path: ".devcontainer/devcontainer.json", replacements: 1 },
        { path: ".env.example", replacements: 2 },
        { path: ".github/workflows/papilot-relay-deploy.yml", replacements: 1 },
      ]);
      expect(before.totalReplacements).toBe(4);
      expect(repo.read(".env.example")).toContain("T3CODE_PORT");

      // Apply mode rewrites only targeted tracked files and leaves partial identifiers alone.
      const applied = runRebrand({ cwd: repo.dir, check: false });
      expect(applied.changedFiles).toEqual(before.changedFiles);
      expect(repo.read(".devcontainer/devcontainer.json")).toBe(
        '{"remoteEnv":{"PAPILOT_HOME":"/tmp"}}\n',
      );
      expect(repo.read(".env.example")).toBe(
        "PAPILOT_PORT=3773\nPAPILOT_HOST=127.0.0.1\nVENDOR_T3CODE_HOME=keep\n",
      );
      expect(repo.read(".github/workflows/papilot-relay-deploy.yml")).toBe(
        "env:\n  PAPILOT_RELAY_URL: x\n",
      );
      // Excluded files, including build-branded upstream source, stay untouched.
      expect(repo.read("apps/server/src/example.ts")).toContain("T3CODE_HOME");
      expect(repo.read("evals/mcp-tool-use/run.ts")).toContain("T3CODE_EVAL_ANTHROPIC_URL");
      expect(repo.read(".github/workflows/ci.yml")).toContain("T3CODE_PORT");
      expect(repo.read(".repos/upstream/sample.ts")).toContain("T3CODE_HOME");

      // Second run and --check pass cleanly (idempotent).
      const secondRun = runRebrand({ cwd: repo.dir, check: false });
      expect(secondRun.changedFiles).toEqual([]);
      expect(secondRun.totalReplacements).toBe(0);

      const afterCheck = runRebrand({ cwd: repo.dir, check: true });
      expect(afterCheck.changedFiles).toEqual([]);
      expect(afterCheck.totalReplacements).toBe(0);
    } finally {
      repo.cleanup();
    }
  });
});
