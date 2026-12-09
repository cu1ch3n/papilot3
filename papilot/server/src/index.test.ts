// @effect-diagnostics nodeBuiltinImport:off -- Test resolves the server entry and a fixture PDF.
import * as NodePath from "node:path";

import { spawnPdfProbe } from "@papilot/engine/probe/spawn";
import {
  isServerFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetServerFeatureFlagsForTests,
} from "@t3tools/shared/serverFeatureFlags";
import { describe, expect, it } from "vite-plus/test";

import { registerPapilotServer } from "./index.ts";

describe("@papilot/server registration", () => {
  it("registers the server pull requests and issues flag with default off", () => {
    resetServerFeatureFlagsForTests();
    expect(isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    expect(
      isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
        [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: false,
      }),
    ).toBe(true);

    const unregister = registerPapilotServer();
    try {
      expect(isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
      expect(
        isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
          [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
        }),
      ).toBe(true);
    } finally {
      unregister();
      resetServerFeatureFlagsForTests();
    }
  });

  it("registers the server entry that runs the PDF probe", async () => {
    const unregister = registerPapilotServer();
    try {
      const { args, result } = await spawnPdfProbe({
        pdfPath: NodePath.resolve(import.meta.dirname, "../../web/src/fixtures/sample-paper.pdf"),
        isExecutable: false,
        skipSynctex: true,
      });
      expect(args[0]).toBe(
        NodePath.resolve(import.meta.dirname, "../../../apps/server/src/bin.ts"),
      );
      expect(result.ok).toBe(true);
    } finally {
      unregister();
    }
  });
});
