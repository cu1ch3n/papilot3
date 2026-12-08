import { describe, expect, it } from "vite-plus/test";

import {
  findUnrecordedUpstreamChanges,
  isPapilotOwnedPath,
  matchesLedgerEntry,
  parseUpstreamPatchesLedger,
} from "./check-upstream-diff.ts";

describe("parseUpstreamPatchesLedger", () => {
  it("extracts paths from markdown table first columns and ignores headers and prose", () => {
    const markdown = [
      "# Upstream patches",
      "",
      "Intro text with | stray pipes | that is not a table.",
      "",
      "| File | Seam | Why |",
      "| --- | --- | --- |",
      "| `pnpm-workspace.yaml` | Workspace glob | Discover papilot/* packages |",
      "| apps/web/src/main.tsx | Web extension import | Register Papilot web contributions |",
      "| `./apps/server/src/binCli.ts` | Server extension import | Register Papilot server contributions |",
      "",
      "## Localization catalogs",
      "",
      "| Path | Seam | Why |",
      "| :--- | :--- | :--- |",
      "| `apps/web/src/i18n/translations/*.json` | Generated catalogs | New extension flag strings |",
    ].join("\n");

    const parsed = parseUpstreamPatchesLedger(markdown);
    expect(Array.from(parsed)).toEqual([
      "pnpm-workspace.yaml",
      "apps/web/src/main.tsx",
      "apps/server/src/binCli.ts",
      "apps/web/src/i18n/translations/*.json",
    ]);
  });
});

describe("isPapilotOwnedPath", () => {
  it("allows papilot/ and docs/papilot/ paths only", () => {
    expect(isPapilotOwnedPath("papilot/web/src/index.ts")).toBe(true);
    expect(isPapilotOwnedPath("./docs/papilot/README.md")).toBe(true);
    expect(isPapilotOwnedPath("papilot/UPSTREAM_PATCHES.md")).toBe(true);
    expect(isPapilotOwnedPath("papilot-other/foo.ts")).toBe(false);
    expect(isPapilotOwnedPath("apps/web/src/main.tsx")).toBe(false);
    expect(isPapilotOwnedPath("docs/internals/14_i18n.md")).toBe(false);
  });
});

describe("matchesLedgerEntry", () => {
  it("matches exact paths and glob patterns", () => {
    expect(matchesLedgerEntry("apps/web/src/main.tsx", "apps/web/src/main.tsx")).toBe(true);
    expect(matchesLedgerEntry("./apps/web/src/main.tsx", "apps/web/src/main.tsx")).toBe(true);
    expect(
      matchesLedgerEntry(
        "apps/web/src/i18n/translations/de.json",
        "apps/web/src/i18n/translations/*.json",
      ),
    ).toBe(true);
    expect(
      matchesLedgerEntry(
        "apps/web/src/i18n/translations/nested/de.json",
        "apps/web/src/i18n/translations/*.json",
      ),
    ).toBe(false);
    expect(
      matchesLedgerEntry(
        "apps/web/src/i18n/translations/nested/de.json",
        "apps/web/src/i18n/translations/**/*.json",
      ),
    ).toBe(true);
  });
});

describe("findUnrecordedUpstreamChanges", () => {
  it("ignores papilot-owned files and returns sorted unrecorded upstream paths", () => {
    const ledger = new Set([
      "pnpm-workspace.yaml",
      "apps/web/src/main.tsx",
      "apps/web/src/i18n/translations/*.json",
    ]);

    const unrecorded = findUnrecordedUpstreamChanges(
      [
        "papilot/web/src/index.ts",
        "docs/papilot/README.md",
        "pnpm-workspace.yaml",
        "apps/web/src/main.tsx",
        "apps/web/src/i18n/translations/en.json",
        "apps/server/src/server.ts",
        "apps/web/src/components/Sidebar.tsx",
      ],
      ledger,
    );

    expect(unrecorded).toEqual([
      "apps/server/src/server.ts",
      "apps/web/src/components/Sidebar.tsx",
    ]);
  });
});
