// @effect-diagnostics nodeBuiltinImport:off -- Tests run the identity scanner against temp git repos.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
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
  it("rejects entries missing path, valid token, or reason", () => {
    expect(() =>
      parseIdentityAllowlist(JSON.stringify({ entries: [{ path: "a.ts", token: "t3code" }] })),
    ).toThrow(/missing "reason"/);
    expect(() =>
      parseIdentityAllowlist(
        JSON.stringify({ entries: [{ path: "a.ts", token: "unknown", reason: "x" }] }),
      ),
    ).toThrow(/unknown token/);
  });
});

describe("runIdentityCheck", () => {
  it("fails on unallowlisted tracked hits and built artifacts, and passes when allowlisted", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/server/src/leak.ts", 'export const origin = "t3code://app";\n');
      repo.write("apps/server/src/ok.ts", 'export const origin = "papilot://app";\n');
      repo.write("apps/server/dist/client/index.html", "<title>T3 Code</title>\n");
      repo.git("add", "apps/server/src/leak.ts", "apps/server/src/ok.ts");

      const first = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [],
      });
      expect(first.builtArtifactsChecked).toEqual(["apps/server/dist/client/index.html"]);
      expect(first.hits.map((hit) => `${hit.path}:${hit.token}`)).toEqual([
        "apps/server/dist/client/index.html:T3 Code",
        "apps/server/src/leak.ts:t3code",
        "apps/server/src/leak.ts:t3-scheme",
      ]);

      const allowlisted = runIdentityCheck({
        cwd: repo.dir,
        allowlistEntries: [
          {
            path: "apps/server/src/leak.ts",
            token: "t3code",
            reason: "fixture allowlist",
          },
          {
            path: "apps/server/src/leak.ts",
            token: "t3-scheme",
            reason: "fixture allowlist",
          },
          {
            path: "apps/server/dist/client/index.html",
            token: "T3 Code",
            reason: "fixture allowlist",
          },
        ],
      });
      expect(allowlisted.hits).toEqual([]);
      expect(allowlisted.allowlistedHitCount).toBe(3);
    } finally {
      repo.cleanup();
    }
  });
});
