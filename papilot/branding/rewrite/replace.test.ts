import { describe, expect, it } from "vite-plus/test";

import { brandCatalog, runtimeMessageKey } from "./catalog.ts";
import { BRAND_TABLE, createReplacer } from "./replace.ts";
import { isEnvPrefix } from "./vocabulary.ts";

const replacer = createReplacer();

describe("brand table", () => {
  it("has no global entry that is only an env-name prefix", () => {
    expect(Object.keys(BRAND_TABLE.replace).filter(isEnvPrefix)).toEqual([]);
  });

  it("never both replaces and keeps a token", () => {
    expect(BRAND_TABLE.keep.filter((token) => token in BRAND_TABLE.replace)).toEqual([]);
  });
});

describe("createReplacer", () => {
  it("replaces whole env names, copy and owned hosts", () => {
    expect(
      replacer.replace(
        'process.env.T3CODE_HOME; m(msg("Enjoying T3 Code?")); "https://app.t3.codes/threads"',
        "apps/server/src/x.ts",
      ),
    ).toBe(
      'process.env.PAPILOT_HOME; m(msg("Enjoying Papilot?")); "https://app.papilot.ai/threads"',
    );
  });

  it("leaves longer names and kept tokens alone", () => {
    const code =
      "T3CODE_HOMEWARD; // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- x";
    expect(replacer.replace(code, "apps/web/src/x.ts")).toBe(code);
  });

  it("applies prefix entries only in the file they belong to", () => {
    const code = 'normalizedKey.startsWith("T3CODE_")';
    expect(replacer.replace(code, "apps/server/src/terminal/Manager.ts")).toBe(
      'normalizedKey.startsWith("PAPILOT_")',
    );
    expect(replacer.replace(code, "apps/server/src/other.ts")).toBe(code);
  });
});

describe("brandCatalog", () => {
  it("keeps a plain msg() translated after its text is branded", () => {
    const source = "Enjoying T3 Code?";
    const key = runtimeMessageKey(source);
    const { catalog, added } = brandCatalog(
      { [key]: "Vous aimez T3 Code ?" },
      { [key]: source },
      replacer,
      "apps/web/src/i18n/translations/fr.json",
    );
    expect(added).toBe(1);
    expect(catalog[runtimeMessageKey("Enjoying Papilot?")]).toBe("Vous aimez Papilot ?");
    // Compile-hashed call sites keep the original key.
    expect(catalog[key]).toBe("Vous aimez Papilot ?");
  });

  it("adds no key when the original key is not the source's runtime hash", () => {
    const { catalog, added } = brandCatalog(
      { compiled: "Environnement T3 Code" },
      { compiled: "T3 Code environment" },
      replacer,
      "apps/web/src/i18n/translations/fr.json",
    );
    expect(added).toBe(0);
    expect(catalog).toEqual({ compiled: "Environnement Papilot" });
  });
});
