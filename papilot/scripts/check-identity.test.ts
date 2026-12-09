// @effect-diagnostics nodeBuiltinImport:off -- Tests run the identity scanner against temp git repos.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  collectGeneratedArtifacts,
  isIdentityScanTargetPath,
  parseIdentityAllowlist,
  runIdentityCheck,
  scanContentForIdentityTokens,
} from "./check-identity.ts";

function makeTempRepo(): {
  readonly dir: string;
  readonly git: (...args: ReadonlyArray<string>) => string;
  readonly write: (relativePath: string, content: string) => void;
  readonly cleanup: () => void;
} {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-identity-"));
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
    cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

describe("scanContentForIdentityTokens", () => {
  it("detects every tracked upstream identity token family", () => {
    const content = [
      'const svc = "t3code";',
      'const reg = "HKLM\\\\SOFTWARE\\\\Policies\\\\T3Tools\\\\T3Code";',
      'const name = "T3 Code";',
      'const repo = "pingdotgg/t3code";',
      'const url = "https://app.t3.codes";',
      'const home = "~/.t3/userdata";',
      'const dotDir = ".t3/device";',
      'const runner = "run-t3.sh";',
      'const scheme = "t3code://app";',
      'const shortScheme = "t3://open";',
    ].join("\n");

    const hits = scanContentForIdentityTokens("apps/server/src/example.ts", content);
    const tokens = new Set(hits.map((hit) => hit.token));
    expect(tokens).toEqual(
      new Set([
        "t3code",
        "T3Code",
        "T3 Code",
        "T3Tools",
        "pingdotgg",
        "t3.codes",
        ".t3-home",
        "run-t3",
        "t3-scheme",
      ]),
    );
  });

  it("counts every occurrence on a single line rather than stopping after the first match", () => {
    const hits = scanContentForIdentityTokens(
      "apps/server/src/example.ts",
      'const a = "T3 Code"; const b = "T3 Code"; const c = "T3 Code";',
    );
    expect(hits.filter((hit) => hit.token === "T3 Code")).toHaveLength(3);
  });

  it("does not flag Papilot-branded text", () => {
    const content = [
      'const svc = "papilot";',
      'const reg = "HKLM\\\\SOFTWARE\\\\Policies\\\\Papilot\\\\Papilot";',
      'const name = "Papilot";',
      'const repo = "cu1ch3n/papilot3";',
      'const url = "https://app.papilot.ai";',
      'const home = "~/.papilot3/userdata";',
      'const runner = "run-papilot.sh";',
      'const scheme = "papilot://app";',
    ].join("\n");

    expect(scanContentForIdentityTokens("apps/server/src/example.ts", content)).toEqual([]);
  });
});

describe("isIdentityScanTargetPath", () => {
  it("scans tracked source while excluding vendored, generated, and hash-keyed i18n files", () => {
    expect(isIdentityScanTargetPath("apps/server/src/httpCors.ts")).toBe(true);
    expect(isIdentityScanTargetPath("scripts/install.sh")).toBe(true);
    expect(isIdentityScanTargetPath(".github/workflows/papilot-ci.yml")).toBe(true);
    expect(isIdentityScanTargetPath(".repos/effect/README.md")).toBe(false);
    expect(isIdentityScanTargetPath(".github/workflows/release.yml")).toBe(false);
    expect(isIdentityScanTargetPath("apps/web/src/i18n/translations/en.json")).toBe(false);
  });
});

describe("parseIdentityAllowlist", () => {
  it("rejects entries missing path, valid token, specific reason, or pinning constraint", () => {
    expect(() =>
      parseIdentityAllowlist(
        JSON.stringify({ entries: [{ path: "a.ts", token: "t3code", maxMatches: 1 }] }),
      ),
    ).toThrow(/missing "reason"/);
    expect(() =>
      parseIdentityAllowlist(
        JSON.stringify({
          entries: [{ path: "a.ts", token: "unknown", reason: "x", maxMatches: 1 }],
        }),
      ),
    ).toThrow(/unknown token/);
    expect(() =>
      parseIdentityAllowlist(
        JSON.stringify({
          entries: [{ path: "a.ts", token: "t3code", reason: "unpinned entry" }],
        }),
      ),
    ).toThrow(/must pin "maxMatches" and\/or "matchPattern"/);
    expect(() =>
      parseIdentityAllowlist(
        JSON.stringify({
          entries: [
            {
              path: "a.ts",
              token: "t3code",
              reason:
                "upstream source comment, internal identifier, or runtime-branded i18n source literal",
              maxMatches: 1,
            },
          ],
        }),
      ),
    ).toThrow(/generic catch-all reason is disallowed/);
    expect(() =>
      parseIdentityAllowlist(
        JSON.stringify({
          entries: [
            {
              path: "**/*.test.*",
              token: "T3 Code",
              reason: "wildcard test fixture",
              maxMatches: 10,
            },
          ],
        }),
      ),
    ).toThrow(/wildcard paths are disallowed/);
  });
});

describe("runIdentityCheck", () => {
  it("fails on unallowlisted tracked hits, built artifacts, missing required artifacts, and new hits in pinned files", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "apps/server/src/leak.ts",
        ["// legacy comment mentioning t3code", 'export const origin = "t3code://app";', ""].join(
          "\n",
        ),
      );
      repo.write("apps/server/src/ok.ts", 'export const origin = "papilot://app";\n');
      repo.write("apps/web/dist/index.html", "<title>T3 Code</title>\n");
      repo.git("add", "apps/server/src/leak.ts", "apps/server/src/ok.ts");

      // Missing required manifest and CLI bundle fail instead of passing vacuously.
      const missingCheck = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        requireArtifacts: true,
      });
      expect(missingCheck.missingArtifacts).toEqual([
        "apps/server/dist/bin.mjs",
        "apps/web/dist/manifest.webmanifest",
        "apps/server/dist (no emitted modules found)",
      ]);

      // Adding the remaining required artifacts clears missingArtifacts, while HTML, CLI, and secondary dist chunks still fail.
      repo.write("apps/web/dist/manifest.webmanifest", '{"name":"Papilot"}\n');
      repo.write("apps/web/dist/assets/chunk-secondary.js", 'export const label = "T3 Code";\n');
      repo.write("apps/server/dist/bin.mjs", 'console.log("T3 Code CLI");\n');
      repo.write(
        "apps/server/dist/chunk-worker.mjs",
        'export const err = "edit ~/.t3/settings";\n',
      );
      const withArtifacts = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        requireArtifacts: true,
      });
      expect(withArtifacts.missingArtifacts).toEqual([]);
      expect(withArtifacts.builtArtifactsChecked).toEqual([
        "apps/server/dist/bin.mjs",
        "apps/web/dist/index.html",
        "apps/web/dist/manifest.webmanifest",
        "apps/server/dist/chunk-worker.mjs",
        "apps/web/dist/assets/chunk-secondary.js",
      ]);
      expect(withArtifacts.hits.map((hit) => `${hit.path}:L${hit.line}:${hit.token}`)).toEqual([
        "apps/server/dist/bin.mjs:L1:T3 Code",
        "apps/server/dist/chunk-worker.mjs:L1:.t3-home",
        "apps/server/src/leak.ts:L1:t3code",
        "apps/server/src/leak.ts:L2:t3code",
        "apps/server/src/leak.ts:L2:t3-scheme",
        "apps/web/dist/assets/chunk-secondary.js:L1:T3 Code",
        "apps/web/dist/index.html:L1:T3 Code",
      ]);

      // Clean CLI + secondary chunks + pinning only L1 comment via matchPattern + maxMatches:1 still catches L2 leak!
      repo.write("apps/server/dist/bin.mjs", 'console.log("Papilot CLI");\n');
      repo.write("apps/server/dist/chunk-worker.mjs", 'export const err = "edit ~/.papilot3";\n');
      repo.write("apps/web/dist/assets/chunk-secondary.js", 'export const label = "Papilot";\n');
      const pinnedOnlyComment = runIdentityCheck({
        cwd: repo.dir,
        requireArtifacts: true,
        allowlistEntries: [
          {
            path: "apps/server/src/leak.ts",
            token: "t3code",
            reason: "fixture comment pin",
            matchPattern: "^// legacy comment",
            maxMatches: 1,
          },
          {
            path: "apps/web/dist/index.html",
            token: "T3 Code",
            reason: "fixture html pin",
            maxMatches: 1,
          },
        ],
      });
      expect(pinnedOnlyComment.hits.map((hit) => `${hit.path}:L${hit.line}:${hit.token}`)).toEqual([
        "apps/server/src/leak.ts:L2:t3code",
        "apps/server/src/leak.ts:L2:t3-scheme",
      ]);

      // Exceeding maxMatches fails immediately even when matchPattern matches every line.
      repo.write(
        "apps/server/src/leak.ts",
        [
          "// legacy comment mentioning t3code",
          "// legacy comment mentioning t3code again",
          "",
        ].join("\n"),
      );
      const countExceeded = runIdentityCheck({
        cwd: repo.dir,
        requireArtifacts: true,
        allowlistEntries: [
          {
            path: "apps/server/src/leak.ts",
            token: "t3code",
            reason: "fixture count pin",
            matchPattern: "^// legacy comment",
            maxMatches: 1,
          },
          {
            path: "apps/web/dist/index.html",
            token: "T3 Code",
            reason: "fixture html pin",
            maxMatches: 1,
          },
        ],
      });
      expect(countExceeded.hits.map((hit) => `${hit.path}:L${hit.line}:${hit.token}`)).toEqual([
        "apps/server/src/leak.ts:L2:t3code",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("renders and scans generated GNOME extension, install scripts, and mobile app.config variants with zero leaks", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const artifacts = collectGeneratedArtifacts(repoRoot, { includeCliRuntime: false });
    const names = artifacts.map(([name]) => name);
    expect(names).toContain("generated:gnome-extension/captureService.js");
    expect(names).toContain("generated:gnome-extension/captureFeedback.js");
    expect(names).toContain("generated:gnome-extension/metadata.json");
    expect(names).toContain("generated:install-scripts/install.sh");
    expect(names).toContain("generated:install-scripts/install.ps1");
    expect(names).toContain("generated:mobile-app-config/development.json");
    expect(names).toContain("generated:mobile-app-config/preview.json");
    expect(names).toContain("generated:mobile-app-config/production.json");
    expect(names).toContain("generated:boot-service/systemd.service");
    expect(names).toContain("generated:boot-service/launchd.plist");
    expect(names).toContain("generated:boot-service/windows-task.xml");
    for (const [name, content] of artifacts) {
      expect(scanContentForIdentityTokens(name, content)).toEqual([]);
    }
  });

  it("scans desktop app.asar contents and fails when missing or leaking upstream identity", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/server/dist/bin.mjs", 'console.log("Papilot CLI");\n');
      repo.write("apps/web/dist/index.html", "<title>Papilot</title>\n");
      repo.write("apps/web/dist/manifest.webmanifest", '{"name":"Papilot"}\n');

      // Missing desktop ASAR fails loudly instead of passing vacuously.
      const missingAsar = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        requireArtifacts: true,
        desktopAsarPath: "release/app.asar",
      });
      expect(missingAsar.missingArtifacts).toEqual(["release/app.asar"]);

      // Build a minimal valid ASAR containing both package.json and a leaked dist-electron/main.js.
      const pkgPayload = Buffer.from('{"name":"papilot","productName":"Papilot"}\n', "utf8");
      const mainPayload = Buffer.from('console.log("T3 Code Desktop");\n', "utf8");
      const combinedPayload = Buffer.concat([pkgPayload, mainPayload]);
      const headerJson = Buffer.from(
        JSON.stringify({
          files: {
            "package.json": { size: pkgPayload.byteLength, offset: "0" },
            "dist-electron": {
              files: {
                "main.js": {
                  size: mainPayload.byteLength,
                  offset: String(pkgPayload.byteLength),
                },
              },
            },
          },
        }),
        "utf8",
      );
      const pad = (4 - (headerJson.byteLength % 4)) % 4;
      const headerPickleSize = 8 + headerJson.byteLength + pad;
      const asar = Buffer.alloc(8 + headerPickleSize + combinedPayload.byteLength);
      asar.writeUInt32LE(4, 0);
      asar.writeUInt32LE(headerPickleSize, 4);
      asar.writeUInt32LE(4 + headerJson.byteLength + pad, 8);
      asar.writeUInt32LE(headerJson.byteLength, 12);
      headerJson.copy(asar, 16);
      combinedPayload.copy(asar, 8 + headerPickleSize);
      const asarFile = NodePath.join(repo.dir, "release/app.asar");
      NodeFS.mkdirSync(NodePath.dirname(asarFile), { recursive: true });
      NodeFS.writeFileSync(asarFile, asar);

      const leakedAsar = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        requireArtifacts: true,
        desktopAsarPath: "release/app.asar",
      });
      expect(leakedAsar.missingArtifacts).toEqual([]);
      expect(leakedAsar.builtArtifactsChecked).toContain("asar:dist-electron/main.js");
      expect(leakedAsar.hits.map((hit) => `${hit.path}:L${hit.line}:${hit.token}`)).toEqual([
        "asar:dist-electron/main.js:L1:T3 Code",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("flags upstream binary/SVG marketing assets and drifted SECURITY.md reporting URLs", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "apps/marketing/src/layouts/Layout.astro",
        '<meta name="twitter:site" content="@t3dotgg" />\n<path d="M33.4509 93V47.56H15.5309V37H64.3309" />\n',
      );
      repo.write("SECURITY.md", "# Security\nReport bugs to nobody@example.com.\n");
      repo.write(".github/SECURITY.md", "# Security policy\nNo URL here.\n");

      const result = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        includeBuiltArtifacts: false,
      });
      expect(result.hits.map((hit) => `${hit.path}:${hit.token}`)).toEqual([
        "apps/marketing/src/layouts/Layout.astro:upstream-asset",
        "apps/marketing/src/layouts/Layout.astro:upstream-asset",
        "SECURITY.md:security-url-drift",
        ".github/SECURITY.md:security-url-drift",
      ]);
    } finally {
      repo.cleanup();
    }
  });
});
