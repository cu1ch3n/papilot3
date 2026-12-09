// @effect-diagnostics nodeBuiltinImport:off -- Test uses temp git repos to verify CI ref resolution.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  findUnrecordedUpstreamChanges,
  isCodemodOnlyDiff,
  isPapilotOwnedPath,
  matchesLedgerEntry,
  parseUpstreamPatchesLedger,
  runUpstreamDiffCheck,
} from "./check-upstream-diff.ts";
import { runRebrand } from "./rebrand.ts";

describe("parseUpstreamPatchesLedger", () => {
  it("extracts paths from markdown table first columns and ignores headers and prose", () => {
    const markdown = [
      "# Upstream patches",
      "",
      "Intro text with | stray pipes | that is not a table.",
      "",
      "| File | Seam | Why |",
      "| --- | --- | --- |",
      "| `pnpm-workspace.yaml` | Workspace glob | Discover papilot/* packages |",
      "| apps/web/src/main.tsx | Web extension import | Register Papilot web contributions |",
      "| `./apps/server/src/binCli.ts` | Server extension import | Register Papilot server contributions |",
      "",
      "## Localization catalogs",
      "",
      "| Path | Seam | Why |",
      "| :--- | :--- | :--- |",
      "| `apps/web/src/i18n/translations/*.json` | Generated catalogs | New extension flag strings |",
    ].join("\n");

    const parsed = parseUpstreamPatchesLedger(markdown);
    expect(Array.from(parsed)).toEqual([
      "pnpm-workspace.yaml",
      "apps/web/src/main.tsx",
      "apps/server/src/binCli.ts",
      "apps/web/src/i18n/translations/*.json",
    ]);
  });
});

describe("isPapilotOwnedPath", () => {
  it("allows papilot/, docs/papilot/, and .github/workflows/papilot-*.yml paths only", () => {
    expect(isPapilotOwnedPath("papilot/web/src/index.ts")).toBe(true);
    expect(isPapilotOwnedPath("./docs/papilot/README.md")).toBe(true);
    expect(isPapilotOwnedPath("papilot/UPSTREAM_PATCHES.md")).toBe(true);
    expect(isPapilotOwnedPath(".github/workflows/papilot-ci.yml")).toBe(true);
    expect(isPapilotOwnedPath(".github/workflows/papilot-upstream-sync.yml")).toBe(true);
    expect(isPapilotOwnedPath(".github/workflows/papilot-relay-deploy.yml")).toBe(true);
    expect(isPapilotOwnedPath("./.github/workflows/papilot-custom.yml")).toBe(true);
    expect(isPapilotOwnedPath(".github/workflows/ci.yml")).toBe(false);
    expect(isPapilotOwnedPath(".github/workflows/papilot-ci.yaml")).toBe(false);
    expect(isPapilotOwnedPath(".github/workflows/nested/papilot-ci.yml")).toBe(false);
    expect(isPapilotOwnedPath("papilot-other/foo.ts")).toBe(false);
    expect(isPapilotOwnedPath("apps/web/src/main.tsx")).toBe(false);
    expect(isPapilotOwnedPath("docs/internals/14_i18n.md")).toBe(false);
  });
});

describe("matchesLedgerEntry", () => {
  it("matches exact paths and glob patterns", () => {
    expect(matchesLedgerEntry("apps/web/src/main.tsx", "apps/web/src/main.tsx")).toBe(true);
    expect(matchesLedgerEntry("./apps/web/src/main.tsx", "apps/web/src/main.tsx")).toBe(true);
    expect(
      matchesLedgerEntry(
        "apps/web/src/i18n/translations/de.json",
        "apps/web/src/i18n/translations/*.json",
      ),
    ).toBe(true);
    expect(
      matchesLedgerEntry(
        "apps/web/src/i18n/translations/nested/de.json",
        "apps/web/src/i18n/translations/*.json",
      ),
    ).toBe(false);
    expect(
      matchesLedgerEntry(
        "apps/web/src/i18n/translations/nested/de.json",
        "apps/web/src/i18n/translations/**/*.json",
      ),
    ).toBe(true);
  });
});

describe("findUnrecordedUpstreamChanges", () => {
  it("ignores papilot-owned files and returns sorted unrecorded upstream paths", () => {
    const ledger = new Set([
      "pnpm-workspace.yaml",
      "apps/web/src/main.tsx",
      "apps/web/src/i18n/translations/*.json",
    ]);

    const unrecorded = findUnrecordedUpstreamChanges(
      [
        "papilot/web/src/index.ts",
        "docs/papilot/README.md",
        ".github/workflows/papilot-ci.yml",
        ".github/workflows/papilot-upstream-sync.yml",
        ".github/workflows/papilot-relay-deploy.yml",
        ".github/workflows/ci.yml",
        "pnpm-workspace.yaml",
        "apps/web/src/main.tsx",
        "apps/web/src/i18n/translations/en.json",
        "apps/server/src/server.ts",
        "apps/web/src/components/Sidebar.tsx",
      ],
      ledger,
    );

    expect(unrecorded).toEqual([
      ".github/workflows/ci.yml",
      "apps/server/src/server.ts",
      "apps/web/src/components/Sidebar.tsx",
    ]);
  });
});

describe("runUpstreamDiffCheck", () => {
  it("works when refs/remotes/upstream/main exists without a configured upstream remote (CI layout)", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-diff-guard-"));
    try {
      const git = (...args: ReadonlyArray<string>) => {
        const result = NodeChildProcess.spawnSync("git", args, {
          cwd: tempDir,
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
      NodeFS.writeFileSync(NodePath.join(tempDir, "README.md"), "upstream\n");
      git("add", "README.md");
      git("commit", "-m", "base");
      const baseSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/upstream/main", baseSha);

      NodeFS.mkdirSync(NodePath.join(tempDir, ".github/workflows"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, ".github/workflows/papilot-ci.yml"),
        "name: Papilot CI\n",
      );
      NodeFS.mkdirSync(NodePath.join(tempDir, "papilot"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "papilot/UPSTREAM_PATCHES.md"),
        "| File | Seam | Why |\n| --- | --- | --- |\n",
      );

      const result = runUpstreamDiffCheck({ cwd: tempDir });
      expect(result.mergeBase).toBe(baseSha);
      expect(result.changedUpstreamFiles).toEqual([]);
      expect(result.codemodOnlyFiles).toEqual([]);
      expect(result.unrecordedFiles).toEqual([]);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts codemod-only upstream files without ledger rows and rejects hand edits", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-diff-codemod-"));
    try {
      const git = (...args: ReadonlyArray<string>) => {
        const result = NodeChildProcess.spawnSync("git", args, {
          cwd: tempDir,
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
      NodeFS.mkdirSync(NodePath.join(tempDir, "infra/relay/src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "infra/relay/src/codemodOnly.ts"),
        "export const port = process.env.T3CODE_PORT;\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "infra/relay/src/seamPlusCodemod.ts"),
        "export const host = process.env.T3CODE_HOST;\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "infra/relay/src/unrecordedHandEdit.ts"),
        "export const home = process.env.T3CODE_HOME;\n",
      );
      NodeFS.mkdirSync(NodePath.join(tempDir, "apps/server/src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "apps/server/src/buildBranded.ts"),
        "export const home = process.env.T3CODE_HOME;\n",
      );
      git("add", "-A");
      git("commit", "-m", "upstream base");
      const baseSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/upstream/main", baseSha);

      NodeFS.mkdirSync(NodePath.join(tempDir, "papilot"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "papilot/UPSTREAM_PATCHES.md"),
        [
          "| File | Seam | Why |",
          "| --- | --- | --- |",
          "| `infra/relay/src/seamPlusCodemod.ts` | Seam | Recorded seam edit |",
        ].join("\n"),
      );

      // Apply codemod to all three tracked files.
      runRebrand({ cwd: tempDir, check: false });

      // Add a real seam edit to the recorded file and an unrecorded extra edit to the third file.
      NodeFS.appendFileSync(
        NodePath.join(tempDir, "infra/relay/src/seamPlusCodemod.ts"),
        "export const seam = true;\n",
      );
      NodeFS.appendFileSync(
        NodePath.join(tempDir, "infra/relay/src/unrecordedHandEdit.ts"),
        "export const sneaky = true;\n",
      );

      // Build-branded source must stay main's bytes, so a codemod rename there needs a ledger row.
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "apps/server/src/buildBranded.ts"),
        "export const home = process.env.PAPILOT_HOME;\n",
      );

      const result = runUpstreamDiffCheck({ cwd: tempDir });
      expect(result.codemodOnlyFiles).toEqual(["infra/relay/src/codemodOnly.ts"]);
      expect(result.unrecordedFiles).toEqual([
        "apps/server/src/buildBranded.ts",
        "infra/relay/src/unrecordedHandEdit.ts",
      ]);

      // Reverting the extra hand edit makes the guard pass completely.
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "infra/relay/src/unrecordedHandEdit.ts"),
        "export const home = process.env.PAPILOT_HOME;\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "apps/server/src/buildBranded.ts"),
        "export const home = process.env.T3CODE_HOME;\n",
      );
      const clean = runUpstreamDiffCheck({ cwd: tempDir });
      expect(clean.codemodOnlyFiles).toEqual([
        "infra/relay/src/codemodOnly.ts",
        "infra/relay/src/unrecordedHandEdit.ts",
      ]);
      expect(clean.unrecordedFiles).toEqual([]);
      expect(isCodemodOnlyDiff("T3CODE_HOME", "PAPILOT_HOME")).toBe(true);
      expect(isCodemodOnlyDiff("T3CODE_HOME", "PAPILOT_HOME + 1")).toBe(false);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a codemod-only file whose Git executable mode changed from upstream", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-diff-mode-"));
    try {
      const git = (...args: ReadonlyArray<string>) => {
        const result = NodeChildProcess.spawnSync("git", args, {
          cwd: tempDir,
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
      const scriptPath = NodePath.join(tempDir, ".github/scripts/example.sh");
      NodeFS.mkdirSync(NodePath.dirname(scriptPath), { recursive: true });
      NodeFS.writeFileSync(scriptPath, '#!/bin/sh\necho "$T3CODE_HOME"\n', { mode: 0o755 });
      git("add", "-A");
      git("update-index", "--chmod=+x", ".github/scripts/example.sh");
      git("commit", "-m", "upstream base");
      const baseSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/upstream/main", baseSha);

      NodeFS.mkdirSync(NodePath.join(tempDir, "papilot"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "papilot/UPSTREAM_PATCHES.md"),
        "| File | Seam | Why |\n| --- | --- | --- |\n",
      );

      // Codemod preserves mode -> accepted as codemod-only.
      runRebrand({ cwd: tempDir, check: false });
      const preserved = runUpstreamDiffCheck({ cwd: tempDir });
      expect(preserved.codemodOnlyFiles).toEqual([".github/scripts/example.sh"]);
      expect(preserved.unrecordedFiles).toEqual([]);

      // Dropping executable bit (mode 100755 -> 100644) must fail the guard.
      NodeFS.chmodSync(scriptPath, 0o644);
      git("update-index", "--chmod=-x", ".github/scripts/example.sh");
      const modeLost = runUpstreamDiffCheck({ cwd: tempDir });
      expect(modeLost.codemodOnlyFiles).toEqual([]);
      expect(modeLost.unrecordedFiles).toEqual([".github/scripts/example.sh"]);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
