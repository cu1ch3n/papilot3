import type { Annotation } from "@papilot/contracts";
import type { ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { toManuscriptAnnotation, toProblems, toProgress, toServerKind } from "./serverMapping";

describe("server mapping", () => {
  it("maps a server annotation to the workspace shape, keeping its SyncTeX source", () => {
    const annotation: Annotation = {
      id: "a1",
      projectId: "p1" as ProjectId,
      key: "build-1",
      kind: "rect",
      page: 0,
      rect: [0.1, 0.1, 0.3, 0.2],
      comment: "Enlarge this figure.",
      quote: "",
      group: "blue",
      source: { file: "main.tex", lines: [40, 42] },
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    };
    expect(toManuscriptAnnotation(annotation)).toEqual({
      id: "a1",
      page: 0,
      rect: [0.1, 0.1, 0.3, 0.2],
      rects: [[0.1, 0.1, 0.3, 0.2]],
      quote: "",
      comment: "Enlarge this figure.",
      kind: "region",
      group: "yellow",
      stamp: undefined,
      buildKey: "build-1",
      source: { file: "main.tex", lines: [40, 42] },
      createdAt: "2023-11-14T22:13:20.000Z",
      updatedAt: "2023-11-14T22:13:21.000Z",
    });
    expect(toServerKind("region")).toBe("rect");
    expect(toServerKind("text")).toBe("text");
  });

  it("maps build progress and problems", () => {
    expect(toProgress({ step: "bibliography", pass: 2, pages: 3, total: 6, startedAt: 5 })).toEqual(
      { phase: "bibliography", phaseCode: "bibliography", pass: 2, progress: 0.5, startedAt: 5 },
    );
    expect(toProgress(undefined)).toBeNull();
    expect(
      toProblems([
        { kind: "error", severity: "error", message: "Repeated entry", file: "refs.bib", line: 2 },
      ]),
    ).toEqual([
      {
        id: "0:error:refs.bib:2",
        kind: "error",
        severity: "error",
        message: "Repeated entry",
        file: "refs.bib",
        line: 2,
      },
    ]);
  });
});
