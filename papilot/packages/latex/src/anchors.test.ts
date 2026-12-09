import { describe, expect, it } from "vite-plus/test";

import {
  anchor,
  findQuoteLines,
  followAnchor,
  followLines,
  isSourceAnchor,
  opcodes,
  settleLines,
} from "./anchors.ts";

describe("@papilot/latex anchors", () => {
  it("follows insertions, local edits, and moved passages, and refuses deletions or ambiguous duplicates", () => {
    const before = ["heading", "", "A unique paragraph.", "Its second line.", "", "end"];
    const follow = (after: string[]) => followAnchor(before, after, [3, 4], opcodes(before, after));

    expect(follow(["new", ...before])).toEqual([4, 5]);
    expect(follow([...before.slice(0, 2), "A changed paragraph.", ...before.slice(3)])).toEqual([
      3, 4,
    ]);
    expect(follow(["heading", "", "", "end", "", ...before.slice(2, 4)])).toEqual([6, 7]);
    expect(follow(["heading", "", "", "end"])).toBeNull();
    expect(follow(["replacement of heading and passage", "end"])).toBeNull();
    expect(followAnchor(before, before, [3, 4], null)).toBeNull();

    const repeated = ["start", "same", "", "middle", "same", "", "end"];
    expect(
      followAnchor(
        repeated,
        ["insert", ...repeated],
        [5, 5],
        opcodes(repeated, ["insert", ...repeated]),
      ),
    ).toEqual([6, 6]);

    const duplicate = ["start", "same", "middle", "same", "end"];
    const removed = ["start", "middle", "same", "end"];
    const changed = ["start", "changed", "middle", "same", "end"];
    expect(followAnchor(duplicate, removed, [2, 2], opcodes(duplicate, removed))).toBeNull();
    expect(followAnchor(duplicate, changed, [2, 2], opcodes(duplicate, changed))).toEqual([2, 2]);

    const adjacent = ["start", "same", "same", "end"];
    const survivor = ["start", "same", "end"];
    expect(followAnchor(adjacent, survivor, [2, 2], opcodes(adjacent, survivor))).toBeNull();
    expect(followAnchor(survivor, adjacent, [2, 2], opcodes(survivor, adjacent))).toBeNull();
  });

  it("validates source anchor structure and settles SyncTeX boundary lines", () => {
    expect(isSourceAnchor({ file: "main.tex", revision: "a".repeat(64), lines: [1, 2] })).toBe(
      true,
    );
    expect(isSourceAnchor({ file: "main.tex", revision: "a".repeat(64), lines: [0, 2] })).toBe(
      false,
    );
    expect(isSourceAnchor({ file: "main.tex", revision: "short", lines: [1, 2] })).toBe(false);

    expect(followLines(opcodes(["a", "b", "c"], ["x", "a", "b", "c"]), [2, 3])).toEqual([3, 4]);

    const source = [
      "First line ends here",
      "Second line starts with target word",
      "Third line follows",
    ];
    const chars = [..."Second line starts with target word"].map((text) => ({ text }));
    const first = anchor(chars, 0, false);
    const last = anchor(chars, 5, true);
    expect(settleLines(source, [1, 2], first, last)).toEqual([2, 2]);
  });

  it("finds a marked quote in the source when its lines can't be followed, nearest first", () => {
    const source = [
      "\\section{Results}",
      "We report \\emph{seven} pelicans % counted twice",
      "on the shore.",
      "",
      "We report seven pelicans on the shore.",
    ];
    expect(findQuoteLines(source, "We report seven pelicans on the shore", [1, 3])).toEqual([2, 3]);
    expect(findQuoteLines(source, "We report seven pelicans on the shore", [5, 5])).toEqual([5, 5]);
    expect(findQuoteLines(source, "pelicans", [1, 3])).toBeNull();
    expect(findQuoteLines(source, "No such sentence anywhere", [1, 3])).toBeNull();
  });
});
