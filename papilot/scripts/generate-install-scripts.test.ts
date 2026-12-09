import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { PAPILOT_BRANDING } from "../branding/src/index.ts";
import { DEFAULT_APP_BRANDING } from "../../packages/shared/src/branding.ts";
import {
  generateInstallScripts,
  renderInstallPs1,
  renderInstallSh,
} from "./generate-install-scripts.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "..",
);

describe("generate-install-scripts", () => {
  it("renders Papilot release repository, home dir, and executable in install.sh and install.ps1", () => {
    const sh = renderInstallSh(PAPILOT_BRANDING);
    expect(sh).toContain('repo="cu1ch3n/papilot3"');
    expect(sh).toContain('app_home="${PAPILOT_HOME:-$HOME/.papilot3}"');
    expect(sh).toContain('stem="papilot-${version}-${platform}-${arch}"');
    expect(sh).toContain('"${staging}/papilot" --version');
    expect(sh).toContain('first_cli="$(command -v papilot');
    expect(sh).not.toContain("pingdotgg/t3code");
    expect(sh).not.toContain("t3.codes");
    expect(sh).not.toContain("T3 Code");
    expect(sh).not.toContain("npm install -g");
    expect(sh).not.toContain("/.t3");

    const ps1 = renderInstallPs1(PAPILOT_BRANDING);
    expect(ps1).toContain('$repo = "cu1ch3n/papilot3"');
    expect(ps1).toContain('Join-Path $HOME ".papilot3"');
    expect(ps1).toContain('$stem = "papilot-$version-win32-$arch"');
    expect(ps1).toContain('& (Join-Path $staging "papilot.exe") --version');
    expect(ps1).toContain('$shim = Join-Path $binDir "papilot.cmd"');
    expect(ps1).toContain("Get-Command papilot ");
    expect(ps1).not.toContain("pingdotgg/t3code");
    expect(ps1).not.toContain("t3.codes");
    expect(ps1).not.toContain("T3 Code");
    expect(ps1).not.toContain("npm install -g");
    expect(ps1).not.toContain('".t3"');
  });

  it("still renders upstream defaults when passed DEFAULT_APP_BRANDING", () => {
    const sh = renderInstallSh(DEFAULT_APP_BRANDING);
    expect(sh).toContain('repo="pingdotgg/t3code"');
    expect(sh).toContain('app_home="${T3CODE_HOME:-$HOME/.t3}"');
    expect(sh).toContain('stem="t3-${version}-${platform}-${arch}"');
    expect(sh).toContain(
      `https://raw.githubusercontent.com/${DEFAULT_APP_BRANDING.urls.desktopReleaseRepository}/main/scripts/install.sh`,
    );

    const ps1 = renderInstallPs1(DEFAULT_APP_BRANDING);
    expect(ps1).toContain('$repo = "pingdotgg/t3code"');
    expect(ps1).toContain('Join-Path $HOME ".t3"');
    expect(ps1).toContain('$stem = "t3-$version-win32-$arch"');
  });

  it("matches the checked-in scripts/install.sh and scripts/install.ps1", () => {
    const result = generateInstallScripts({ repoRoot: REPO_ROOT, check: true });
    expect(result.drifted).toEqual([]);
  });
});
