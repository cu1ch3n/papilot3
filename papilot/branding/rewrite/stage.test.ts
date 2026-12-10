// @effect-diagnostics nodeBuiltinImport:off -- Exercises build-time file staging directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { brandDesktopStageResources, brandInstalledStage } from "./stage.ts";

const UPSTREAM = ["T3", "Code"].join(" ");

describe("release stage branding", () => {
  let root: string;
  const write = (relative: string, content: string) => {
    const file = NodePath.join(root, relative);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, content);
    return file;
  };
  const read = (relative: string) => NodeFS.readFileSync(NodePath.join(root, relative), "utf8");

  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-stage-test-"));
    process.env.PAPILOT_BRAND = "1";
  });
  afterEach(() => {
    delete process.env.PAPILOT_BRAND;
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  it("brands patched dependencies without writing through store hardlinks", () => {
    const storeFile = write("store/index.js", `// Patched in ${UPSTREAM}.\n`);
    const isolated =
      "stage/node_modules/.pnpm/@scope+dep@1.0.0_patch_hash=abc/node_modules/@scope/dep";
    NodeFS.mkdirSync(NodePath.join(root, isolated), { recursive: true });
    NodeFS.linkSync(storeFile, NodePath.join(root, isolated, "index.js"));
    write("stage/node_modules/hoisted/index.d.ts", `/** ${UPSTREAM} only. */\n`);
    write("stage/node_modules/untouched/index.js", `// ${UPSTREAM}\n`);
    write("stage/patches/dep.patch", `+// ${UPSTREAM}\n`);

    brandInstalledStage(NodePath.join(root, "stage"), {
      "@scope/dep@1.0.0": "patches/dep.patch",
      hoisted: "patches/hoisted.patch",
    });

    expect(read(`${isolated}/index.js`)).toBe("// Patched in Papilot.\n");
    expect(read("store/index.js")).toBe(`// Patched in ${UPSTREAM}.\n`);
    expect(read("stage/node_modules/hoisted/index.d.ts")).toBe("/** Papilot only. */\n");
    expect(read("stage/node_modules/untouched/index.js")).toBe(`// ${UPSTREAM}\n`);
    expect(NodeFS.existsSync(NodePath.join(root, "stage/patches"))).toBe(false);
  });

  it("brands staged desktop resources and drops the upstream DMG artwork", () => {
    write("resources/installer.nsh", `!define NAME "${UPSTREAM}"\n`);
    write("resources/linux/com.t3tools.t3code.metainfo.xml", "<id>com.t3tools.t3code</id>\n");
    write("resources/dmg/dmg-background-latest.svg", "<svg/>\n");

    brandDesktopStageResources(NodePath.join(root, "resources"));

    expect(read("resources/installer.nsh")).toBe('!define NAME "Papilot"\n');
    expect(NodeFS.readdirSync(NodePath.join(root, "resources/linux"))).toEqual([
      "ai.papilot.desktop.metainfo.xml",
    ]);
    expect(read("resources/linux/ai.papilot.desktop.metainfo.xml")).toBe(
      "<id>ai.papilot.desktop</id>\n",
    );
    expect(NodeFS.readdirSync(NodePath.join(root, "resources/dmg"))).toEqual([]);
  });
});
