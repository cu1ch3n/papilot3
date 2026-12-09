import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { checkSystemRequirements, whichExecutable } from "./installation.ts";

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
  it("finds executables on PATH", () => {
    const fake = makeFakeBin(["pdflatex"]);
    try {
      expect(whichExecutable("pdflatex", { PATH: fake.dir }, "darwin")).toBe(
        NodePath.join(fake.dir, "pdflatex"),
      );
      expect(whichExecutable("xelatex", { PATH: fake.dir }, "darwin")).toBeNull();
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
});
