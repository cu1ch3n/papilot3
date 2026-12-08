import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  checkSystemRequirements,
  detectLatex,
  detectPhitex,
  whichExecutable,
} from "./installation.ts";

function makeFakeBin(names: readonly string[]): { dir: string; cleanup: () => void } {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-bin-"));
  for (const name of names) {
    const file = NodePath.join(dir, name);
    NodeFS.writeFileSync(file, "#!/bin/sh\nexit 0\n");
    NodeFS.chmodSync(file, 0o755);
  }
  return {
    dir,
    cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

describe("@papilot/latex installation", () => {
  it("detects TeX Live / MacTeX / BasicTeX installations using mocked probes", async () => {
    const fake = makeFakeBin(["pdflatex", "kpsewhich", "phitex"]);
    try {
      const env = { PATH: fake.dir };
      expect(whichExecutable("pdflatex", env, "darwin")).toBe(NodePath.join(fake.dir, "pdflatex"));

      const mactex = await detectLatex(env, "darwin", async (file) => {
        if (file.endsWith("pdflatex")) return "pdfTeX 3.141592653-2.6-1.40.26 (TeX Live 2024)";
        if (file.endsWith("kpsewhich")) return "/usr/local/texlive/2024";
        if (file === "/usr/sbin/pkgutil") return "pkgid: org.tug.mactex.texlive2024\n";
        return null;
      });
      expect(mactex).toEqual({
        distribution: "MacTeX",
        version: "2024",
        path: "/usr/local/texlive/2024",
      });

      const phitex = await detectPhitex(env, "darwin", async () => "phitex 1.0.4");
      expect(phitex).toBe("1.0.4");
    } finally {
      fake.cleanup();
    }
  });

  it("checks system requirements and retries once on timeout", async () => {
    const fake = makeFakeBin(["git", "latexmk", "synctex", "pdflatex"]);
    try {
      const env = { PATH: fake.dir };
      let latexmkCalls = 0;
      const result = await checkSystemRequirements(env, "linux", async (file) => {
        if (file.endsWith("latexmk")) {
          latexmkCalls += 1;
          return latexmkCalls === 1 ? "timeout" : true;
        }
        return true;
      });
      expect(latexmkCalls).toBe(2);
      expect(result.checks).toEqual([
        { id: "git", ok: true },
        { id: "latexmk", ok: true },
        { id: "synctex", ok: true },
        { id: "tex-engine", ok: true },
      ]);
    } finally {
      fake.cleanup();
    }
  });

  it("returns null installation when no TeX engine is on PATH", async () => {
    const fake = makeFakeBin([]);
    try {
      expect(await detectLatex({ PATH: fake.dir }, "linux")).toBeNull();
      expect(await detectPhitex({ PATH: fake.dir }, "linux")).toBeNull();
    } finally {
      fake.cleanup();
    }
  });
});
