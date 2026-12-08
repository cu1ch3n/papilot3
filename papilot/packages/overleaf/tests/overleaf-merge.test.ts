// @effect-diagnostics nodeBuiltinImport:off -- Uses node:assert/strict matching the ported test suite.
import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import { merge3, restore } from "../src/merge.ts";
import { fc } from "./fixtures/property.ts";

test("merges change each side once, by lines and then by characters", () => {
  NodeAssert.equal(merge3("a\n", "a\nb\n", "A\nb\n").text, "A\nb\n");
  NodeAssert.deepEqual(
    merge3(
      "We have 100 apples and 20 pears.\n",
      "We have 1000 apples and 20 pears.\n",
      "We have 100 apples and 25 pears.\n",
    ),
    { text: "We have 1000 apples and 25 pears.\n", conflicts: [] },
  );
  NodeAssert.deepEqual(
    merge3(
      "In the begining was the word.\n",
      "In the beginning was the word.\n",
      "In the begining was the Word.\n",
    ),
    { text: "In the beginning was the Word.\n", conflicts: [] },
  );
  const close = merge3(
    "See fig:1 and tab:2.\n",
    "See fig:11 and tab:2.\n",
    "See fig:1 and tab:3.\n",
  );
  NodeAssert.ok(
    close.text === "See fig:11 and tab:3.\n" ||
      close.conflicts.some((conflict) => conflict.ours.includes("fig:11")),
  );
  NodeAssert.deepEqual(merge3("xab", "xabb", "Yxabb"), { text: "Yxabb", conflicts: [] });
  NodeAssert.equal(
    merge3("\\item one\n", "\\item one\n\\item two\n", "\\item One\n\\item two\n").text,
    "\\item One\n\\item two\n",
  );
  NodeAssert.deepEqual(
    merge3(
      "The cat sat on the mat.\n",
      "The cat sat on the red mat.\n",
      "The black cat sat on the mat.\n",
    ),
    { text: "The black cat sat on the red mat.\n", conflicts: [] },
  );
  NodeAssert.deepEqual(merge3("one\ntwo\n", "ONE\ntwo\n", "one\nTWO\n"), {
    text: "ONE\nTWO\n",
    conflicts: [],
  });
});

test("a passage both sides changed keeps Overleaf’s text, and the author’s can be put back", () => {
  const merged = merge3(
    "one\ntwo\nthree\n",
    "one\ntwo (mine)\nthree\n",
    "one\nTWO (Overleaf)\nthree\n",
  );
  NodeAssert.equal(merged.text, "one\nTWO (Overleaf)\nthree\n");
  NodeAssert.equal(merged.conflicts.length, 1);
  NodeAssert.equal(restore(merged.text, merged.conflicts[0]!), "one\ntwo (mine)\nthree\n");
  NodeAssert.equal(restore("changed entirely\n", merged.conflicts[0]!), null);
});

test("restoring a whole-file deletion requires the file to remain empty", () => {
  const conflict = { ours: "My text", theirs: "", before: "", after: "" };
  NodeAssert.equal(restore("", conflict), "My text");
  NodeAssert.equal(restore("Someone added new text", conflict), null);
});

test("merging is safe whatever both sides did", () => {
  const text = fc
    .array(fc.constantFrom("a\n", "b\n", "c", " ", "x\n"), { maxLength: 8 })
    .map((parts) => parts.join(""));
  fc.assert(
    fc.property(text, text, text, (base, ours, theirs) => {
      const merged = merge3(base, ours, theirs);
      if (ours === theirs) NodeAssert.equal(merged.text, theirs);
      if (base === ours) NodeAssert.equal(merged.text, theirs);
      if (base === theirs) NodeAssert.equal(merged.text, ours);
      if (!merged.conflicts.length && ours === base) NodeAssert.equal(merged.text, theirs);
    }),
    { numRuns: 3000 },
  );
});
