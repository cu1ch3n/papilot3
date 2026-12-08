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
  it("includes apps, packages, scripts, infra, docs, papilot, root files, and Papilot workflows", () => {
    expect(isRebrandTargetPath("apps/server/src/cli/config.ts")).toBe(true);
    expect(isRebrandTargetPath("packages/shared/src/devHome.ts")).toBe(true);
    expect(isRebrandTargetPath("scripts/dev-runner.ts")).toBe(true);
    expect(isRebrandTargetPath("infra/relay/src/clientConfig.ts")).toBe(true);
    expect(isRebrandTargetPath("docs/user/install.md")).toBe(true);
    expect(isRebrandTargetPath("docs/papilot/relay.md")).toBe(true);
    expect(isRebrandTargetPath("papilot/server/src/index.ts")).toBe(true);
    expect(isRebrandTargetPath(".env.example")).toBe(true);
    expect(isRebrandTargetPath("SECURITY.md")).toBe(true);
    expect(isRebrandTargetPath(".github/workflows/papilot-relay-deploy.yml")).toBe(true);
    expect(isRebrandTargetPath(".github/actions/eas-local-build/action.yml")).toBe(true);
    expect(isRebrandTargetPath(".github/scripts/set-mobile-version.cjs")).toBe(true);
  });

  it("excludes .repos, vendored/generated paths, disabled upstream workflows, and hash-keyed i18n", () => {
    expect(isRebrandTargetPath(".repos/effect/README.md")).toBe(false);
    expect(isRebrandTargetPath("apps/mobile/modules/t3-terminal/Vendor/foo.h")).toBe(false);
    expect(isRebrandTargetPath("packages/effect-codex-app-server/src/_generated/a.ts")).toBe(false);
    expect(isRebrandTargetPath("pnpm-lock.yaml")).toBe(false);
    expect(isRebrandTargetPath(".github/workflows/ci.yml")).toBe(false);
    expect(isRebrandTargetPath(".github/workflows/release.yml")).toBe(false);
    expect(isRebrandTargetPath("apps/desktop/src/i18n/translations/en.json")).toBe(false);
    expect(isRebrandTargetPath("apps/desktop/src/backend/DesktopHomeOwner.ts")).toBe(false);
    expect(isRebrandTargetPath("packages/shared/src/branding.ts")).toBe(false);
    expect(isRebrandTargetPath("papilot/scripts/rebrand.ts")).toBe(false);
    expect(isRebrandTargetPath("papilot/UPSTREAM_PATCHES.md")).toBe(false);
    expect(isRebrandTargetPath("docs/papilot/development.md")).toBe(false);
    expect(isRebrandTargetPath("evals/shared/proxy.ts")).toBe(false);
  });
});

describe("rebrandContent", () => {
  it("deterministically and idempotently rewrites T3CODE_ to PAPILOT_", () => {
    const input = [
      'const home = process.env.T3CODE_HOME ?? "";',
      'const relay = process.env.VITE_T3CODE_RELAY_URL ?? "";',
      'const envLine = "foo\\nT3CODE_LAN=false";',
      "declare const __T3CODE_BUILD_CHANNEL__: string;",
    ].join("\n");

    const once = rebrandContent(input);
    expect(once).toBe(
      [
        'const home = process.env.PAPILOT_HOME ?? "";',
        'const relay = process.env.VITE_PAPILOT_RELAY_URL ?? "";',
        'const envLine = "foo\\nPAPILOT_LAN=false";',
        "declare const __PAPILOT_BUILD_CHANNEL__: string;",
      ].join("\n"),
    );
    expect(rebrandContent(once)).toBe(once);
  });
});

describe("runRebrand", () => {
  it("supports --check mode without mutating files, rewrites on apply, and is idempotent", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/server/src/example.ts", "export const home = process.env.T3CODE_HOME;\n");
      repo.write(".env.example", "T3CODE_PORT=3773\nT3CODE_HOST=127.0.0.1\n");
      repo.write(".github/workflows/ci.yml", "env:\n  T3CODE_PORT: 3773\n");
      repo.write(".github/workflows/papilot-relay-deploy.yml", "env:\n  T3CODE_RELAY_URL: x\n");
      repo.write(".repos/upstream/sample.ts", "export const x = process.env.T3CODE_HOME;\n");
      repo.git("add", "-A");
      repo.git("commit", "-m", "initial");

      // Check mode reports pending rewrites without changing files on disk.
      const before = runRebrand({ cwd: repo.dir, check: true });
      expect(before.changedFiles).toEqual([
        { path: ".env.example", replacements: 2 },
        { path: ".github/workflows/papilot-relay-deploy.yml", replacements: 1 },
        { path: "apps/server/src/example.ts", replacements: 1 },
      ]);
      expect(before.totalReplacements).toBe(4);
      expect(repo.read("apps/server/src/example.ts")).toContain("T3CODE_HOME");

      // Apply mode rewrites only targeted tracked files.
      const applied = runRebrand({ cwd: repo.dir, check: false });
      expect(applied.changedFiles).toEqual(before.changedFiles);
      expect(repo.read("apps/server/src/example.ts")).toBe(
        "export const home = process.env.PAPILOT_HOME;\n",
      );
      expect(repo.read(".env.example")).toBe("PAPILOT_PORT=3773\nPAPILOT_HOST=127.0.0.1\n");
      expect(repo.read(".github/workflows/papilot-relay-deploy.yml")).toBe(
        "env:\n  PAPILOT_RELAY_URL: x\n",
      );
      // Excluded files stay untouched.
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
