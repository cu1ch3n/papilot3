import { describe, expect, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };

import {
  countProblems,
  ManuscriptBuild,
  PaperProject,
  PaperProjectConfigureInput,
  PapilotRpcError,
} from "./index.ts";

const encodePaper = Schema.encodeSync(PaperProject);
const decodePaper = Schema.decodeSync(PaperProject);
const decodePaperOption = Schema.decodeUnknownOption(PaperProject);
const encodeConfigure = Schema.encodeSync(PaperProjectConfigureInput);
const decodeConfigure = Schema.decodeSync(PaperProjectConfigureInput);
const encodeBuild = Schema.encodeSync(ManuscriptBuild);
const decodeBuild = Schema.decodeSync(ManuscriptBuild);

describe("@papilot/contracts schemas", () => {
  it("round-trips PaperProject, PaperProjectConfigureInput, ManuscriptBuild, and PapilotRpcError", () => {
    const projectId = "proj-1" as ProjectId;
    const paper = {
      projectId,
      main: "main.tex",
      engine: "pdflatex" as const,
      sourceDir: "",
      haltOnError: false,
      latexmkrc: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    expect(decodePaper(encodePaper(paper))).toEqual(paper);

    const cfg = { projectId, main: "paper/main.tex", engine: "xelatex" as const, latexmkrc: null };
    expect(decodeConfigure(encodeConfigure(cfg))).toEqual(cfg);

    const build = {
      status: "ready" as const,
      key: "abc123",
      current: true,
      pages: [[612, 792] as [number, number]],
      problems: countProblems([
        { severity: "error", kind: "error" },
        { severity: "warning", kind: "label", key: "sec:intro" },
        { severity: "warning", kind: "label", key: "sec:intro" },
        { severity: "minor", kind: "overfull" },
      ]),
    };
    const decodedBuild = decodeBuild(encodeBuild(build));
    expect(decodedBuild).toEqual(build);
    expect(decodedBuild.problems).toEqual({ errors: 1, warnings: 1, minor: 1 });

    expect(Option.isNone(decodePaperOption({ ...paper, engine: "unknown-engine" }))).toBe(true);

    const rpcErr = new PapilotRpcError({ code: "invalid_input", message: "bad input" });
    expect(rpcErr._tag).toBe("PapilotRpcError");
    expect(rpcErr.code).toBe("invalid_input");
  });

  it("resolves every package export", async () => {
    const unresolved: string[] = [];
    for (const [name, target] of Object.entries(packageJson.exports)) {
      await import(/* @vite-ignore */ `../${target.import.replace(/^\.\//, "")}`).catch(() =>
        unresolved.push(name),
      );
    }
    expect(unresolved).toEqual([]);
  });
});
