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
    expect(isIdentityScanTargetPath("infra/relay/src/worker.ts")).toBe(true);
    expect(isIdentityScanTargetPath("scripts/install.sh")).toBe(true);
    expect(isIdentityScanTargetPath(".github/workflows/papilot-ci.yml")).toBe(true);
    expect(isIdentityScanTargetPath(".repos/effect/README.md")).toBe(false);
    expect(isIdentityScanTargetPath(".github/workflows/release.yml")).toBe(false);
    expect(isIdentityScanTargetPath("apps/web/src/i18n/translations/en.json")).toBe(false);
  });

  it("leaves upstream source that Papilot builds brand at build time to the release scan", () => {
    expect(isIdentityScanTargetPath("apps/server/src/httpCors.ts")).toBe(false);
    expect(isIdentityScanTargetPath("packages/shared/src/branding.ts")).toBe(false);
    expect(isIdentityScanTargetPath("scripts/dev-runner.ts")).toBe(false);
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
  it("fails on unallowlisted tracked hits, missing or empty release inputs, and new hits in pinned files", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "infra/relay/src/leak.ts",
        ["// legacy comment mentioning t3code", 'export const origin = "t3code://app";', ""].join(
          "\n",
        ),
      );
      repo.write("infra/relay/src/ok.ts", 'export const origin = "papilot://app";\n');
      // Build-branded upstream source is main's bytes; only its release output is scanned.
      repo.write("apps/server/src/upstream.ts", 'export const name = "T3 Code";\n');
      repo.git("add", "-A");
      const web = { label: "web", path: "apps/web/dist" };
      const server = { label: "server", path: "apps/server/dist" };

      // Missing and empty release inputs fail instead of passing vacuously.
      const missing = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        releaseInputs: [web],
      });
      expect(missing.missingArtifacts).toEqual(["web=apps/web/dist"]);
      NodeFS.mkdirSync(NodePath.join(repo.dir, "apps/web/dist"), { recursive: true });
      const empty = runIdentityCheck({ cwd: repo.dir, allowlistEntries: [], releaseInputs: [web] });
      expect(empty.missingArtifacts).toEqual(["web=apps/web/dist (empty)"]);

      // Every staged file is scanned, including emitted cookie names, link paths and env names.
      repo.write("apps/web/dist/index.html", "<title>T3 Code</title>\n");
      repo.write("apps/web/dist/assets/chunk.js", 'document.cookie = "t3_session=1";\n');
      repo.write("apps/server/dist/bin.mjs", 'route("/link/t3code"); env.T3CODE_HOME;\n');
      const leaking = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        releaseInputs: [web, server],
      });
      expect(leaking.missingArtifacts).toEqual([]);
      expect(leaking.builtArtifactsChecked).toEqual(["web: 2 file(s)", "server: 1 file(s)"]);
      expect(leaking.hits.map((hit) => `${hit.path}:${hit.token}`).toSorted()).toEqual(
        [
          "infra/relay/src/leak.ts:t3code",
          "infra/relay/src/leak.ts:t3code",
          "infra/relay/src/leak.ts:t3-scheme",
          "server/bin.mjs:t3code",
          "server/bin.mjs:t3-env",
          "server/bin.mjs:vocabulary",
          "server/bin.mjs:vocabulary",
          "web/assets/chunk.js:t3-session-cookie",
          "web/assets/chunk.js:vocabulary",
          "web/index.html:T3 Code",
          "web/index.html:vocabulary",
        ].toSorted(),
      );

      // Pinning only the L1 comment via matchPattern + maxMatches:1 still catches the L2 leak.
      repo.write("apps/web/dist/assets/chunk.js", 'document.cookie = "papilot_session=1";\n');
      repo.write("apps/server/dist/bin.mjs", 'route("/link/papilot"); env.PAPILOT_HOME;\n');
      const pinnedOnlyComment = runIdentityCheck({
        cwd: repo.dir,
        releaseInputs: [web, server],
        allowlistEntries: [
          {
            path: "infra/relay/src/leak.ts",
            token: "t3code",
            reason: "fixture comment pin",
            matchPattern: "^// legacy comment",
            maxMatches: 1,
          },
          { path: "web/index.html", token: "T3 Code", reason: "fixture html pin", maxMatches: 1 },
          {
            path: "web/index.html",
            token: "vocabulary",
            reason: "fixture html pin",
            maxMatches: 1,
          },
        ],
      });
      expect(pinnedOnlyComment.hits.map((hit) => `${hit.path}:L${hit.line}:${hit.token}`)).toEqual([
        "infra/relay/src/leak.ts:L2:t3code",
        "infra/relay/src/leak.ts:L2:t3-scheme",
      ]);

      // Exceeding maxMatches fails even when matchPattern matches every line.
      repo.write(
        "infra/relay/src/leak.ts",
        [
          "// legacy comment mentioning t3code",
          "// legacy comment mentioning t3code again",
          "",
        ].join("\n"),
      );
      const countExceeded = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [
          {
            path: "infra/relay/src/leak.ts",
            token: "t3code",
            reason: "fixture count pin",
            matchPattern: "^// legacy comment",
            maxMatches: 1,
          },
        ],
      });
      expect(countExceeded.hits.map((hit) => `${hit.path}:L${hit.line}:${hit.token}`)).toEqual([
        "infra/relay/src/leak.ts:L2:t3code",
      ]);

      // Pinning more hits than the scan finds is stale, so counts stay exact.
      const overPinned = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [
          { path: "infra/relay/src/leak.ts", token: "t3code", reason: "fixture", maxMatches: 3 },
        ],
      });
      expect(overPinned.hits).toEqual([]);
      expect(overPinned.staleAllowlistEntries).toEqual([
        "infra/relay/src/leak.ts [t3code]: pins 3, matched 2",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("renders and scans Papilot-generated install scripts and mobile app.config variants with zero leaks", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const artifacts = collectGeneratedArtifacts(repoRoot, { includeCliRuntime: false });
    expect(artifacts.map(([name]) => name)).toEqual([
      "generated:install-scripts/install.sh",
      "generated:install-scripts/install.ps1",
      "generated:mobile-app-config/development.json",
      "generated:mobile-app-config/preview.json",
      "generated:mobile-app-config/production.json",
    ]);
    for (const [name, content] of artifacts) {
      expect(scanContentForIdentityTokens(name, content)).toEqual([]);
    }
  });

  it("expands staged archives and flags upstream file names and upstream brand images only", () => {
    const repo = makeTempRepo();
    try {
      const upstreamIcon = Buffer.from("upstream app icon bytes");
      const providerIcon = Buffer.from("provider icon bytes");
      repo.write("assets/prod/icon.png", upstreamIcon.toString("latin1"));
      repo.write("apps/web/src/assets/provider.png", providerIcon.toString("latin1"));
      repo.git("add", "-A");

      const pkgPayload = Buffer.from('{"name":"papilot","productName":"Papilot"}\n', "utf8");
      const mainPayload = Buffer.from('console.log("T3 Code Desktop");\n', "utf8");
      const combinedPayload = Buffer.concat([pkgPayload, mainPayload]);
      const headerJson = Buffer.from(
        JSON.stringify({
          files: {
            "package.json": { size: pkgPayload.byteLength, offset: "0" },
            "dist-electron": {
              files: {
                "main.js": { size: mainPayload.byteLength, offset: String(pkgPayload.byteLength) },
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
      const stage = NodePath.join(repo.dir, "stage");
      NodeFS.mkdirSync(NodePath.join(stage, "resources/icons"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(stage, "resources/app.asar"), asar);
      NodeFS.writeFileSync(NodePath.join(stage, "resources/icons/app.png"), upstreamIcon);
      NodeFS.writeFileSync(NodePath.join(stage, "resources/icons/provider.png"), providerIcon);
      NodeFS.mkdirSync(NodePath.join(repo.dir, "cli/t3-1.0.0-linux-x64"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo.dir, "cli/t3-1.0.0-linux-x64/papilot"), "Papilot\n");
      NodeChildProcess.execFileSync(
        "tar",
        ["-czf", "../stage/cli.tar.gz", "t3-1.0.0-linux-x64/papilot"],
        // macOS tar otherwise adds AppleDouble `._*` members.
        { cwd: NodePath.join(repo.dir, "cli"), env: { ...process.env, COPYFILE_DISABLE: "1" } },
      );

      const result = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
        releaseInputs: [{ label: "desktop", path: "stage" }],
      });
      expect(result.missingArtifacts).toEqual([]);
      expect(result.hits.map((hit) => `${hit.path}:${hit.token}:${hit.match}`).toSorted()).toEqual(
        [
          "desktop/cli.tar.gz!/t3-1.0.0-linux-x64/papilot:t3-filename:t3-1.0.0-linux-x64",
          "desktop/resources/app.asar!/dist-electron/main.js:T3 Code:T3 Code",
          "desktop/resources/app.asar!/dist-electron/main.js:vocabulary:T3 Code",
          "desktop/resources/icons/app.png:upstream-asset:assets/prod/icon.png",
        ].toSorted(),
      );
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
