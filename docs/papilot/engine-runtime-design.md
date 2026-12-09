# Engine runtime: design and plan (phase 1)

Status: design and code audit only. No fixes are implemented. Line references are to `5cb00cd755` unless marked `main` (origin/main `501afa878c`).

Policy is decided and not reopened here:

- Shipped artifacts contain no copyleft code, except exactly four allowlisted entries: `heic-to` (LGPL), `@breezystack/lamejs` (LGPL), `libatomic` and `libffmpeg`.
- Build-time-only tools pass by classification, never by allowlist.
- LGPL modules ship verbatim and un-bundled.
- MuPDF stays out. Every PDF backend sits behind the engine's PDF adapter.
- The engine LICENSE keeps "Copyright (c) 2026 Cui Chen" above "Copyright (c) 2026 Papilot contributors".

## 0. Summary

1. The last ten rounds failed to converge for three reasons:
   - the audit worked backwards from build output: source maps, filesystem walks, regex on notices, and grepping build-script source;
   - "what ships" had several sources of truth;
   - fallbacks failed open.
2. In the new design, each artifact _part_ takes its list of what ships from the build tool that produced it:
   - Rolldown's output bundle, for web, server and the desktop shell;
   - the runtime-asset registry;
   - the stage's own pnpm install report;
   - Metro's module graph;
   - Expo's autolinking resolver.
3. One policy function, `decide(component, part)`, judges every component. It uses deny-by-default SPDX classification and matches allowlist entries exactly on id, version, license and part.
4. One gate function, `auditArtifact(dir, parts)`, runs at the end of every artifact build. It checks:
   - file-ownership closure: every file in the artifact has a declared owner;
   - notice closure: every shipped component has a notice;
   - LGPL integrity;
   - sentinels, which prove that the inventory actually sees content.
5. LGPL integrity:
   - Each shipped file's hash must equal the pinned file hash.
   - The lockfile integrity must equal the pin.
   - The shipped notice's SHA-256 must equal the pinned notice digest exactly, so a truncated notice fails.
   - The pins are derived from the integrity-verified tarball, not from `node_modules`.
6. Mobile follows the direction change:
   - a Metro guard in the real `metro.config.js`, which throws and caches only successes;
   - an Expo autolinking audit;
   - a lockfile audit, run in the `eas-build-post-install` hook.

   The forensic source-map audit is deleted.

7. Engine:
   - One column classifier, based on evidence from whitespace channels with no width-ratio rule. It fixes the short right column, keeps tables intact, and handles spanning content and three columns.
   - The whole page tree is validated eagerly, including `/Count` at every node and agreement with PDFium.
   - Inspection budgets are per page and independent of the cache.
   - The probe has a real failure type.
8. Simplicity:
   - `scripts/lib/third-party-licenses.ts` returns byte-identical to main (4,178 → 1,078 lines).
   - Papilot's license code drops from ≈3,700 to ≈1,270 production lines, and the upstream seams to ≈70 lines.
   - License tests drop from ≈2,330 to ≈900 lines.
9. Desktop `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE`:
   - The stage inputs and the install command are identical to main's.
   - The stage never has a lockfile, and its manifest carries `packageManager`. So pnpm 12's env installer fails whenever frozen mode reaches the stage install.
   - I expect it to reproduce on main as well. I couldn't run it, because `pnpm` was never idle (§5).
10. §2 maps every finding from rounds 1–11 to a design element, or marks it "held" or "moot". §6 lists six open questions, each with a recommendation.

## 1. License enforcement

### 1.1 Why ten rounds did not converge

| Root cause                                                           | Evidence at `5cb00cd755`                                                                                                                                                                                                                                                                                                                                                                                | What replaces it                                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Forensic reconstruction.** "What ships" was inferred from outputs. | Source-map path parsing and pairing (`third-party-licenses.ts:2486–2593`, `:2864–3196`). Notice regexes (`isCopyleftNoticeText` `:1883`; `/\bLGPL\b\|GNU LESSER…/` `:2282`). Sniffing shipped code (`LIBDE265_VERSION`, `LameInternalFlags`, a mupdf regex in `auditShippedArtifactDir` `:3607`). Grepping `scripts/build-cli-archive.ts` source for `libatomic.so.1` (`auditShippedLicenses` `:3912`). | The build tool's own graph or file list, per part (§1.3).                              |
| **Several sources of truth.**                                        | Manifest walk, filesystem walk, source maps, hardcoded web subdirectory candidates, and `KNOWN_WEB_PACKAGE_WASM_OWNERS` (`:1938`), each disagreeing with the others at the edges.                                                                                                                                                                                                                       | One inventory per part, plus closure: the listing must equal the inventory.            |
| **Fail-open defaults.**                                              | A dependency-walk fallback when autolinking is missing (`discoverMobileNativePackageRoots` `:2726`). The guard returns early when it finds no package root (`createMobileBundleLicenseGuard` `:3495`). `@t3tools/` and `@papilot/` are exempted by name. A missing web manifest skips the web audit.                                                                                                    | Missing input throws (§1.5). First-party status is decided by location, never by name. |
| **Non-independent oracles.**                                         | The HEIC notice is compared against the installed `LICENSE`, the same file it was generated from (`:2062`). The lamejs notice is checked by regex (`:2282`). Both pass a truncated notice.                                                                                                                                                                                                              | Pins derived from the integrity-verified tarball, with exact digest equality (§1.6).   |
| **Tests shaped by review rounds.**                                   | String-search wiring tests. An 838-line combined `build-license-wiring.test.ts` that times out at 60 s. Tests named after rounds.                                                                                                                                                                                                                                                                       | One check per invariant, each with a behavioural fixture and a named mutation (§1.8).  |
| **A rewrite of an upstream file.**                                   | About 3,100 added lines in `scripts/lib/third-party-licenses.ts`, a merge hazard. Its test imported `build-desktop-artifact.ts`, which caused TS6307.                                                                                                                                                                                                                                                   | The policy lives in `papilot/scripts/licenses/`, with about 70 lines of seams (§4).    |

### 1.2 Model and invariants

```ts
type PartId =
  | "web-client" // apps/web Vite output
  | "server-bundle" // apps/server Vite/tsdown output
  | "runtime-assets" // getServerRuntimeAssets() registry (pdfium.wasm, synctex.wasm, notices)
  | "server-runtime-deps" // stage install of selectCliRuntimeExternalDependencies (+ desktop deps)
  | "desktop-shell" // apps/desktop Vite output (main/preload)
  | "electron-runtime" // Electron prebuilt copied by electron-builder
  | "cli-native" // native libs copied by build-cli-archive (libatomic on linux)
  | "mobile-js" // Metro graph
  | "mobile-native"; // Expo autolinking result

type ComponentRef =
  | { readonly kind: "npm"; readonly name: string; readonly version: string }
  | { readonly kind: "declared"; readonly id: string } // customNotices entry name
  | { readonly kind: "first-party"; readonly workspace: string }; // pnpm-workspace package dir

// Emitted by the producing build into the part root as license-inventory.json.
// Relative paths and name@version only: a subset of what third-party-licenses.json already discloses.
interface PartInventory {
  readonly schema: 1;
  readonly part: PartId;
  readonly producer:
    | "rolldown"
    | "runtime-asset-registry"
    | "pnpm-stage"
    | "cli-archive"
    | "electron";
  readonly noticeManifest: string; // e.g. "third-party-licenses.json", relative to part root
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly owners: ReadonlyArray<ComponentRef>;
  }>;
  readonly lgplFiles: ReadonlyArray<{
    readonly path: string;
    readonly component: ComponentRef;
    readonly packagePath: string;
  }>;
}

interface AllowlistEntry {
  readonly component: `npm:${string}` | `declared:${string}`;
  readonly version: string; // exact; "Electron 44.10.1" style allowed for declared
  readonly license: string; // exact SPDX expression
  readonly parts: ReadonlyArray<PartId>;
  readonly reason: string;
}

interface Policy {
  readonly allowlist: readonly [AllowlistEntry, AllowlistEntry, AllowlistEntry, AllowlistEntry];
  readonly buildTimeOnly: ReadonlyArray<{
    readonly names: ReadonlyArray<string>;
    readonly reason: string;
  }>;
  readonly declaredFiles: Readonly<Record<string, string>>; // repo-relative source path -> customNotices id
}

type Verdict =
  | { readonly ok: true; readonly basis: "permissive" | "allowlisted" | "first-party" }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-spdx"
        | "unknown-license"
        | "copyleft"
        | "allowlist-mismatch"
        | "build-time-only-shipped"
        | "undeclared-vendored-license"
        | "undeclared-binary"
        | "no-owner";
    };
```

| Invariant             | Statement                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **I1 Policy**         | Every component in every shipped part gets `ok: true` from `decide(component, part)`.                                                                                                                                                                                                                                                                             |
| **I2 Notice closure** | The components of a part must be a subset of the entries in that part's notice manifest, compared by `name@version` or declared id. A superset is allowed, because upstream notices are generated from the production closure.                                                                                                                                    |
| **I3 LGPL integrity** | For each allowlisted LGPL component in a part, all of the following hold. (a) It appears only as verbatim files and is never the owner of a module inside a chunk. (b) Each file's sha256 equals the pin. (c) The lockfile integrity equals the pin. (d) sha256 of the shipped notice equals the pin. (e) `sourceUrl` names a commit or an exact tarball version. |
| **I4 Completeness**   | (a) Every declared part has an inventory. (b) File-ownership closure: the part root's listing equals `inventory.files` plus the gate metadata files. (c) Sentinels are present (§1.5). (d) The pnpm report covers every direct dependency.                                                                                                                        |

### 1.3 Per-artifact source of truth, check, and placement

There is one gate function and one call per artifact, as the last step of the code that assembles that artifact. Rolldown parts and Metro also fail fast inside the build. No separate CI step exists: CI runs the real builds, and the builds run the gate.

| Artifact                                                    | Parts                                                                                           | Single source of truth for "what ships"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Check and where it runs                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Web dist** (`apps/web/dist`)                              | web-client                                                                                      | **Rolldown output bundle.** The `licenseInventoryPlugin("web-client")` plugin is registered in both `plugins` and `worker.plugins`, with `enforce: "post"` so that `generateBundle` runs after `dropUnreferencedAssetsPlugin` (`apps/web/vite.config.ts:269`). Owners come from `chunk.moduleIds`, which covers `?url` and `?inline` provenance, and from `asset.originalFileNames`. A worker build's outputs show up in the main bundle as assets with empty `originalFileNames`, and are claimed by the worker pipeline's inventory, keyed by `fileName`. Files under `publicDir` are taken from Vite's resolved config. | **In build:** `decide()` for every owner in `generateBundle`, which fails fast. **Gate:** `auditArtifact(dist, [{part: "web-client", root: "."}])` in `closeBundle`, after Vite has copied `publicDir`.                                                                                              |
| **Server dist** (`apps/server/dist`)                        | server-bundle, runtime-assets, web-client                                                       | **server-bundle:** the same Rolldown collector, in `apps/server/vite.config.ts`. **runtime-assets:** the `getServerRuntimeAssets()` registry, where each entry names its source path, which `declaredFiles` binds to a declared component. **web-client:** the copied web dist, with its own `license-inventory.json`.                                                                                                                                                                                                                                                                                                     | **In build:** policy on server-bundle. **Gate:** at the end of `writeBundle` in `t3code:stage-runtime-assets`, which is where the branch already calls `auditShippedArtifactDir`.                                                                                                                    |
| **SEA**                                                     | server-bundle, runtime-assets                                                                   | The SEA input directory: the bundle plus staged assets, before blob injection. The blob only contains audited inputs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Gate:** one call in `apps/server/scripts/cli.ts`.                                                                                                                                                                                                                                                  |
| **CLI archive** (`scripts/build-cli-archive.ts` contentDir) | SEA inputs, web-client, server-runtime-deps, cli-native (linux only)                            | **server-runtime-deps:** the stage's `pnpm licenses list --json --prod` and `pnpm list --prod --json --depth Infinity`, run in the stage directory after its install. Package directories come from pnpm's `paths`, not from a filesystem walk. **cli-native:** the return value of `bundleLinuxLibatomic`, `[{path: "lib/libatomic.so.1", component: "declared:libatomic"}]`. No source grepping.                                                                                                                                                                                                                         | **Gate:** one call before archiving.                                                                                                                                                                                                                                                                 |
| **Desktop** (`stageAppDir` after `vp install --prod`)       | desktop-shell, server-bundle, runtime-assets, web-client, server-runtime-deps, electron-runtime | **desktop-shell:** the Rolldown collector in `apps/desktop`. **server-runtime-deps:** the stage's own pnpm report. The stage resolves independently of the root lockfile (§5, Q5), so the root lockfile is _not_ the source of truth here. **electron-runtime:** the declared component `libffmpeg`, whose version must equal the stage's `devDependencies.electron`.                                                                                                                                                                                                                                                      | **Gate:** in `installAndAuditDesktopStage` (`build-desktop-artifact.ts` ≈3851). The Windows sidecar stage is audited as {server-bundle, server-runtime-deps}. **Config test:** electron-builder's `files`, `extraResources` and `extraFiles` must resolve inside `stageAppDir` or the Electron dist. |
| **Mobile JS**                                               | mobile-js                                                                                       | **Metro's module graph at serialization.** `serializer.processModuleFilter` in the real `apps/mobile/metro.config.js` sees every serialized module, including the prelude and polyfills that bypass resolution (Q1).                                                                                                                                                                                                                                                                                                                                                                                                       | **In build:** the guard _throws_ on a disallowed module. Returning `false` would silently drop the module. Verdicts are cached per owner directory, and only successes are cached.                                                                                                                   |
| **Mobile native**                                           | mobile-native                                                                                   | **The Expo autolinking resolver**, `expo-modules-autolinking resolve --platform <p> --json`, plus its `react-native-config` output for RN CLI modules. It is spawned as `process.execPath <resolved JS entry>`, never through a `.cmd` shim.                                                                                                                                                                                                                                                                                                                                                                               | **Preflight:** `apps/mobile/package.json` `eas-build-post-install`, for every profile and both platforms (Q2).                                                                                                                                                                                       |
| **Mobile lockfile**                                         | every production dependency of `apps/mobile`                                                    | `pnpm licenses list --json --prod --filter ./apps/mobile`, run in the EAS working copy. In the spike this listed 681 packages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **Preflight:** the same hook, as defence in depth.                                                                                                                                                                                                                                                   |

**Owner resolution** (`owner.ts`, the same code for Rolldown module ids, Metro paths and autolinking package dirs):

1. Take the `realpath`, then walk up to the nearest `package.json` that has a string `name`.
2. If a `node_modules` segment lies between that package dir and the workspace, or the package lives outside the repo (an external virtual store), the owner is **npm**.
3. Otherwise, if the directory is a workspace package matched by the `pnpm-workspace.yaml` globs, the owner is **first-party**.
4. Anything else throws `no-owner`.

Nothing parses `.pnpm` path segments. Results are memoized per directory.

**First-party rules** replace the name-based exemptions:

- **Vendored-license rule.** Suppose a first-party file has an ancestor directory, below its workspace root, that contains `LICENSE*`, `COPYING*` or `NOTICE*`. That directory must then be the `noticeFile` directory of a declared component whose license passes policy. Examples: `apps/mobile/modules/t3-highlights/Vendor/simde`, `apps/web/src/components/files/office`.
- **Binary rule.** A file ending in `.wasm`, `.node`, `.so*`, `.dylib`, `.dll` or `.exe` that isn't owned by an npm package must appear in `policy.declaredFiles`, matched by exact repo-relative source path, with no substring matching. The planted 8-byte WASM from round 7 fails here.
- **npm-owned binaries.** These inherit the package's license, which is the same trust we give the package's JS.

**Build-time-only.** `buildTimeOnly: [{names: ["lightningcss", "lightningcss-*"], reason: "uniwind compiles CSS during the build; never in the Metro graph or autolinking"}]`.

- It exempts a package from the **mobile lockfile audit only**. A package-level build-tool root can't express this, because `uniwind` is both a runtime and a build-time dependency and depends on `lightningcss` directly.
- If a build-time-only package shows up in any shipped inventory (the Metro guard, autolinking, or any gate part), the result is `build-time-only-shipped`. The classification is therefore verified, not trusted.
- An entry that matches nothing in the closure is stale and fails.

### 1.4 The policy function

```ts
export function classify(
  expression: string,
):
  | { readonly valid: false }
  | { readonly valid: true; readonly permissive: boolean; readonly ids: ReadonlyArray<string> };

export function decide(component: ResolvedComponent, part: PartId, policy: Policy): Verdict;
```

1. **Parsing.** Parse SPDX 2.3 with a real tokenizer and grammar. The existing `tokenizeSpdx` and `classifySpdxLicenseExpression` (`:1197–1474`) move over and are trimmed. `GPL-3.0-only OR` and `MIT) AND GPL-3.0-only` give `invalid-spdx`.
2. **License ids.** Ids are matched case-insensitively against the vendored SPDX list v3.28.0, so `apache-2.0` is valid. The following give `unknown-license` unless an upstream `packageOverrides` entry supplies an SPDX expression: unknown ids, `UNLICENSED`, `Unknown`, `SEE LICENSE IN …`, and `LicenseRef-*`.
3. **Exceptions.** Every `WITH` exception must be on the SPDX exceptions list, so `MIT WITH nonexistent-exception` is invalid.
4. **Deny by default.** The permissive set is an explicit list: MIT, ISC, BSD-2/3-Clause, Apache-2.0, 0BSD, Unlicense, CC0-1.0, CC-BY-4.0, BlueOak-1.0.0, Python-2.0, Zlib, OFL-1.1 and a few more. Anything else, including MPL, EPL, CDDL, EUPL and CC-BY-SA, is not permissive.
5. **Operators.** `OR` is permissive if any branch is; `(BSD-3-Clause OR GPL-2.0)` for node-forge passes. `AND` requires every branch to be permissive.
6. **Allowlist.** A non-permissive component is allowlisted only when its id, exact version, exact license string _and_ `part ∈ parts` all match. A test asserts that `policy.json` contains exactly these four keys: `npm:heic-to@1.5.2` in [web-client], `npm:@breezystack/lamejs@1.2.7` in [server-runtime-deps], `declared:libatomic` in [cli-native], and `declared:libffmpeg` in [electron-runtime].
7. **Build-time-only** packages give `build-time-only-shipped` everywhere except the mobile lockfile audit.
8. **First-party** components give `ok`, subject to the vendored-license and binary rules (§1.3).

### 1.5 Fail-closed rules

| Condition                                                                                                                                                                                                                                                                                                                            | Result                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A declared part has no `license-inventory.json`, or the file doesn't parse or has the wrong schema.                                                                                                                                                                                                                                  | Fail with `missing-inventory`. Never treated as empty.                                                                                                                            |
| The part root listing differs from `inventory.files` plus `{license-inventory.json, noticeManifest}`.                                                                                                                                                                                                                                | Fail with `unclaimed-file` (which also catches a directory without `package.json`) or `missing-file`.                                                                             |
| The notice manifest is missing or empty, or a component has no entry.                                                                                                                                                                                                                                                                | Fail.                                                                                                                                                                             |
| A pnpm report is empty, isn't JSON, came from a pnpm version different from `packageManager`, or `vp pm` printed the "not pnpm" warning and exited 0.                                                                                                                                                                                | Fail.                                                                                                                                                                             |
| A direct dependency of the stage or app manifest is missing from the pnpm report.                                                                                                                                                                                                                                                    | Fail with `coverage`.                                                                                                                                                             |
| The autolinking resolver exits non-zero, prints non-JSON, returns zero modules, or `expo-modules-core` is absent.                                                                                                                                                                                                                    | Fail. There is no fallback walk.                                                                                                                                                  |
| The Metro guard finds no owner, or a non-file module id isn't in the pinned set of Metro virtual ids.                                                                                                                                                                                                                                | Throw.                                                                                                                                                                            |
| An LGPL component has no pin for its `name@version`.                                                                                                                                                                                                                                                                                 | Fail with `no-lgpl-pin`. Upgrades require running the pin script.                                                                                                                 |
| **Sentinels.** An allowlist entry whose part is being audited isn't found in that part. Expected per part: heic-to in web-client, lamejs in server-runtime-deps, libatomic in linux cli-native, libffmpeg in electron-runtime. Declared runtime assets `pdfium.wasm` and `synctex.wasm` are missing. A part has zero npm components. | Fail with `sentinel`. This proves, during real production runs, that the inventory sees content. Mobile-js has no build-time sentinel; for it, anti-vacuity comes from C4 and C9. |

### 1.6 LGPL integrity and notices

**Delivery.**

- `heic-to` is emitted verbatim by `verbatimLgplAssetPlugin`, which is moved from `apps/web/vite.config.ts` (`unminifiedHeicToAssetPlugin`, about 70 lines). The plugin:
  - resolves `heic-to/csp?url` in both the main and worker pipelines;
  - emits `assets/heic-to-1.5.2.js` byte-for-byte from `<pkg>/dist/csp/heic-to.js`;
  - records the file in `lgplFiles`.
- `@breezystack/lamejs` stays a runtime external (`CLI_RUNTIME_EXTERNAL_PREFIXES`). It ships as an npm package and is loaded from `dist/lamejs.js`.

**Pins** live in `papilot/scripts/licenses/pins.json`:

```ts
interface LgplPin {
  readonly component: `npm:${string}`;
  readonly version: string;
  readonly integrity: string; // must equal pnpm-lock.yaml resolution.integrity (root and stage lockfiles)
  readonly files: Readonly<Record<string, string>>; // package-relative path -> sha256 of the verbatim bytes
  readonly licenseFileSha256: string; // tarball LICENSE, from the integrity-verified tarball
  readonly noticeSha256: string; // exact shipped noticeText (line endings normalized to LF, nothing else)
  readonly sourceUrl: string; // tarball URL with exact version, or a /tree/<40-hex>/ commit URL
}
// pins.json also pins the vendored SPDX texts: { spdx: { "LGPL-3.0-only": sha256, "GPL-3.0-only": sha256 } }
```

**Notice text.** The text is deterministic: a header (name, version, license, `sourceUrl`), then the tarball `LICENSE`, then the SPDX LGPL-3.0-only text, then the SPDX GPL-3.0-only text (Q3). It is committed as `papilot/licenses/notices/<name>@<version>.txt` and referenced from upstream `third-party-licenses.config.json` through `packageOverrides[].noticeFile`. Upstream generation is unchanged.

**Independence.** `pin-lgpl.ts` is a maintainer script that also runs as a unit test (`check:lgpl-pins`). It:

1. reads the tarball from the pnpm store by its lockfile integrity, offline, and verifies that integrity;
2. computes `files`, `licenseFileSha256` and the notice;
3. asserts that they equal the committed notice and pins.

The pin therefore never comes from `node_modules` or from the build's notice path. The HEIC "compare to the installed LICENSE" oracle (`:2062`) is deleted.

**Gate check (`lgpl.ts`).** It runs in every artifact whose parts contain the component:

- heic-to: web dist, server dist, CLI archive and desktop, each through its web-client part;
- lamejs: CLI archive, desktop and the Windows sidecar, each through server-runtime-deps.

| Check                                                                                               | Catches                                                                 |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| The component owns no module in any chunk's `moduleIds`.                                            | A worker importing a minified copy (round 7); inlined stubs.            |
| Exactly one file per pinned path, and each `sha256` equals the pin.                                 | Stubbed heic (round 10); padded lamejs (round 9).                       |
| The lockfile `integrity` equals the pin.                                                            | Silent re-resolution.                                                   |
| `sha256(noticeText)` equals `noticeSha256`.                                                         | **A truncated, emptied or replaced notice.** This is the round 11 HIGH. |
| `sourceUrl` matches a commit or exact-version pattern, and the version equals the lockfile version. | Repo-homepage links (round 5, round 8).                                 |

### 1.7 Notices

- **Generation stays upstream.** On main, `thirdPartyLicensesPlugin` builds notices from the production closure plus `moduleIdsFromBundle(bundle)`, plus `customNotices` filtered by bundle. It already uses the real module graph. No upstream generator changes.
- **Superset is fine.** I2 is the only notice check. A superset is legally harmless. The exception is build-time-only packages: `metro.config.js` filters them out of the generated mobile notice module (one line), which answers the round 8 request that notices list only what ships.
- **pdfium.wasm.** Its notice continues to list the embedded libraries (held). It is bound to the shipped file through `declaredFiles`.
- **Engine LICENSE order.** A two-line assertion in the engine package test checks that the first copyright line is Cui Chen's.

### 1.8 Test strategy: behavioural fixtures and named mutations

Rules:

- Tests are named by behaviour.
- No test searches source text.
- No test runs a full application build. The real builds prove the wiring in CI, because the gate runs inside them.
- Each file stays under 300 lines, and the suite totals about 900 lines and runs in under 20 s.
- Phase 2 ships a replay table in which each mutation is applied as a patch, listing the test that fails for the behavioural reason.

| Check                                    | Behavioural fixtures (each must fail)                                                                                                                                                                                                                                                                                                                                                                          | Named mutation it must kill                                                                                        | Why it can't pass vacuously                                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| **C1** SPDX `classify`                   | `GPL-3.0-only OR`; `MIT) AND GPL-3.0-only`; `MIT WITH nonexistent-exception`; MPL-2.0, EPL-2.0, CDDL-1.0, EUPL-1.2; `UNLICENSED`, `Unknown`, unoverridden `LicenseRef-x`. Must pass: `(BSD-3-Clause OR GPL-2.0)` and `apache-2.0`.                                                                                                                                                                             | `mpl-permissive` (add MPL to the permissive set); `skip-exception-check`; `accept-trailing-operator`               | It runs against tables of positive and negative expressions, and both kinds are asserted.                      |
| **C2** Allowlist                         | heic-to@1.5.3; heic-to in `server-bundle`; lamejs with no version; a fifth entry in `policy.json`.                                                                                                                                                                                                                                                                                                             | `ignore-parts`; `ignore-version`                                                                                   | The test asserts that the exact set of four keys is present.                                                   |
| **C3** Rolldown collector                | A three-file fixture Vite project: an MPL package imported from main; imported only from a worker; imported only via `?url`; small enough to inline as a data URI; a GPL-noticed `.wasm` planted in `publicDir`. A real Rolldown build takes about 1 s.                                                                                                                                                        | `main-plugins-only` (drop the `worker.plugins` registration); `ignore-originalFileNames`; `skip-publicDir`         | A sentinel MIT package must appear in the inventory, and the fixture build's listing must equal the inventory. |
| **C4** Real-config attachment            | `vite.resolveConfig` on `apps/web`, `apps/server` and `apps/desktop` (no build): the collector instance, tagged with a `Symbol.for("papilot.licenseInventory")` marker, is present in `plugins`, and in `worker.plugins` for web. `metro-config` `loadConfig({cwd: "apps/mobile"})`, the loader that `expo export:embed` uses during Xcode and Gradle bundling, has the guard marker on `processModuleFilter`. | `remove-from-real-config`, for each config                                                                         | It inspects the resolved runtime objects, not the text. This replaces the 60 s web wiring build.               |
| **C5** Gate closure                      | Per artifact type: an unclaimed 8-byte `.wasm` with an adjacent GPL notice; an empty directory; a missing inventory; a `node_modules/x/` with `index.js` and an MPL `LICENSE` but no `package.json`; a stale inventory listing a deleted file.                                                                                                                                                                 | `skip-unclaimed`; `missing-inventory-as-empty`                                                                     | Closure is equality, so every file is examined by some rule. Sentinels apply too.                              |
| **C6** Stage pnpm report                 | A fixture stage containing an MIT parent with a nested MPL child; an empty report; "not pnpm" warning output with exit 0; a direct dependency missing from the report.                                                                                                                                                                                                                                         | `use-root-lockfile`; `accept-empty-report`                                                                         | Coverage of direct dependencies, plus the lamejs sentinel.                                                     |
| **C7** Notice closure                    | A shipped component with no entry in `third-party-licenses.json`.                                                                                                                                                                                                                                                                                                                                              | `skip-notice-closure`                                                                                              | Components are drawn from the same inventory as C5.                                                            |
| **C8** LGPL                              | heic asset stubbed to two functions; notice with its last line removed; notice emptied; heic bundled into a worker chunk; lamejs `dist/lamejs.js` padded with 1,000 newlines; no pin for `name@version`; integrity mismatch; `sourceUrl` set to the repo homepage.                                                                                                                                             | **`truncated-notice`** (compare by regex or prefix instead of digest); `length-only-file-check`; `skip-in-desktop` | Sentinels require heic-to in web-client and lamejs in server-runtime-deps.                                     |
| **C9** Metro guard                       | A real `Metro.runBuild` of a fixture app, using the real guard factory: (a) it imports an MPL package; (b) it imports the same MPL package twice, and the second import must also fail; (c) a module owner with no `package.json`; (d) the owner lives in an external virtual store outside the repo, and this case must _pass_.                                                                               | `memoize-before-verdict`; `return-false-instead-of-throw`; `name-exemption`                                        | It is a real Metro run, and the fixture also asserts that a permissive module was checked.                     |
| **C10** Autolinking                      | An MPL native module present _only_ in the resolver output; zero modules; resolver exits 1; `lightningcss` appears in the output; a mocked `win32` platform, where the test asserts that spawn received `[process.execPath, <autolinking JS entry>, "resolve", …]`.                                                                                                                                            | `discard-resolver-results`; `fallback-dependency-walk`; `spawn-cmd-shim`                                           | The sentinel `expo-modules-core` must be present.                                                              |
| **C11** Mobile lockfile                  | An MPL runtime dependency; `lightningcss` (must pass); a stale build-time-only entry; an empty report; a missing direct dependency.                                                                                                                                                                                                                                                                            | `buildTimeOnly-as-allowlist`; `accept-empty-report`                                                                | Coverage of direct dependencies, plus a react-native sentinel.                                                 |
| **C12** Declared binaries and components | `libatomic.so.1` present but not returned by `bundleLinuxLibatomic`; libffmpeg version different from the stage's Electron version; `libatomic.so.1.bak`; an undeclared first-party `.node`.                                                                                                                                                                                                                   | `substring-filename-match`; `skip-electron-version-check`                                                          | Allowlist sentinels apply.                                                                                     |
| **C13** EAS hook                         | Execute the `eas-build-post-install` command from `apps/mobile/package.json` against a fixture project containing an MPL native module and an MPL runtime dependency. It must exit non-zero.                                                                                                                                                                                                                   | `remove-preflight-from-hook` (the round 10 survivor)                                                               | The test runs the hook string as executed, rather than searching for it.                                       |
| **C14** Assembly wiring                  | Each assembly function runs on a planted fixture, with an injected fake installer: server dist and SEA (`cli.ts`), the CLI archive content step, `installAndAuditDesktopStage`, and the Windows sidecar.                                                                                                                                                                                                       | `delete-auditArtifact-call`, for each one                                                                          | It is behavioural, so it answers the round 10 revert-proof question.                                           |
| **E1–E4**                                | See §3.                                                                                                                                                                                                                                                                                                                                                                                                        | `width-ratio-25pct`, `skip-count-compare`, `clock-first-tick-only`, `probe-ok-on-missing-sidecar`                  | See §3.                                                                                                        |

## 2. Findings map (rounds 1–11 and the outstanding list)

Legend:

- **Held**: fixed in an earlier round; the regression test stays (renamed by behaviour where needed); no design change.
- **Moot**: the code is deleted.
- **P**: a process item, not a design element.
- L-numbers are §1 elements; E-numbers are §3 elements; C-numbers are §1.8 checks.

| Finding                                                                                           | Disposition                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1.1 `cross-spawn` missing (`commands.mjs:7`)                                                     | Held (process-launch test kept).                                                                                                                                                                                                                                                                       |
| R1.2 LICENSE order; SyncTeX/zlib notice staged                                                    | Held. Enforced by the §1.7 LICENSE assertion and the `synctex.wasm` sentinel plus its declared notice (§1.5, C5).                                                                                                                                                                                      |
| R1.3 The probe can't fail; workspace `mupdf` resolution                                           | E4: a failing result type, golden expectations, and assets that must resolve inside the extracted artifact.                                                                                                                                                                                            |
| R1.4 No AGPL check                                                                                | `decide()`: AGPL is neither permissive nor allowlisted, so it fails in every part. MuPDF is deleted (zero entries in `pnpm-lock.yaml`), and the PDF adapter seam stays.                                                                                                                                |
| R1.5 Upstream call sites import the probe                                                         | Held (generic `serverWorkerSubcommands.ts` registry, ledgered).                                                                                                                                                                                                                                        |
| R1.6 Report accuracy (worker vs wall time, ledger count, `positions.ts`)                          | E4 reports `timingsMs.wall` and `timingsMs.worker` separately. `check:upstream-diff` enforces the ledger. P.                                                                                                                                                                                           |
| R1.7 fmt/lint exclusions too broad                                                                | Held (narrowed; ledger row `vite.config.ts`).                                                                                                                                                                                                                                                          |
| R2 Adapter in engine terms                                                                        | Held (`@papilot/engine/pdf-adapter`).                                                                                                                                                                                                                                                                  |
| R3 Install procedure                                                                              | P.                                                                                                                                                                                                                                                                                                     |
| R4.1–4.4 PDFium stack, ports, MuPDF deletion, shipped notices                                     | Held.                                                                                                                                                                                                                                                                                                  |
| R4.5 CI copyleft guard                                                                            | All of §1.                                                                                                                                                                                                                                                                                             |
| R4.6 No weakened assertions                                                                       | P. Applies again in phase 2.                                                                                                                                                                                                                                                                           |
| R4.7 Four-mode probe; `pnpm why mupdf` empty                                                      | E4 (four-mode equality, artifact-rooted assets) plus `decide()`.                                                                                                                                                                                                                                       |
| R5.1 Rotation/CropBox                                                                             | Held. E2's per-page agreement reuses the same PDFium boxes.                                                                                                                                                                                                                                            |
| R5.2 Glyph identity                                                                               | Held.                                                                                                                                                                                                                                                                                                  |
| R5.3 SVG clips and transparency                                                                   | Held.                                                                                                                                                                                                                                                                                                  |
| R5.4 Annotations disappear                                                                        | Held.                                                                                                                                                                                                                                                                                                  |
| R5.5a The guard walks manifests and web modules only                                              | Per-part sources of truth (§1.3).                                                                                                                                                                                                                                                                      |
| R5.5b Unresolved optional dependencies skipped                                                    | The stage pnpm report describes what was actually installed, and C5 closure applies. `readLockfileOverrides` and `isPlatformSiblingOfParent` (`:1583–1714`) are deleted.                                                                                                                               |
| R5.5c Declared expressions trusted                                                                | Strict SPDX (C1). Binaries can't hide behind a wrapper's MIT license (binary rule, `declaredFiles`).                                                                                                                                                                                                   |
| R5.5d Build-script files, native binaries, WASM                                                   | C5 closure, the binary rule, and the cli-native inventory returned by the copier (C12).                                                                                                                                                                                                                |
| R5.5e Malformed SPDX and unknown licenses                                                         | C1.                                                                                                                                                                                                                                                                                                    |
| R5.5f A single allowlist with package/file, version, license and reason                           | `policy.json` (`AllowlistEntry`, which adds `parts`).                                                                                                                                                                                                                                                  |
| R5.5g libatomic and libffmpeg                                                                     | Declared components, allowlisted (R6), with sentinels (C12).                                                                                                                                                                                                                                           |
| R5.5h libpng and others inside pdfium.wasm                                                        | Held (`pdfium.wasm.LICENSE`), bound to the file through `declaredFiles`.                                                                                                                                                                                                                               |
| R5.6 heic readable and replaceable; versioned source links                                        | §1.6: verbatim asset, pinned `sourceUrl` (C8).                                                                                                                                                                                                                                                         |
| R5.7 Gutter threshold constant                                                                    | E1: evidence from channels, no constant.                                                                                                                                                                                                                                                               |
| R5.8 Supplementary-plane search                                                                   | Held.                                                                                                                                                                                                                                                                                                  |
| R5.9 Selective-render restore; cleanup scopes                                                     | Held.                                                                                                                                                                                                                                                                                                  |
| R5.10 Snap/pad; translation invariance                                                            | Held. E1's metamorphic translation and scale properties extend it.                                                                                                                                                                                                                                     |
| R6 Allowlist of exactly four; any other copyleft fails                                            | C2.                                                                                                                                                                                                                                                                                                    |
| R7.1 Builds never run the audit (planted WASM)                                                    | In-build check plus a gate call per artifact (§1.3), with C5 planted files and C14 wiring.                                                                                                                                                                                                             |
| R7.2 CMap scan cost and budget                                                                    | Held (targeted xref parsing). The E3 per-page budget replaces the document-shared budget.                                                                                                                                                                                                              |
| R7.3 CMap filter chain                                                                            | Held.                                                                                                                                                                                                                                                                                                  |
| R7.4 SVG blend paints the backdrop twice                                                          | Held.                                                                                                                                                                                                                                                                                                  |
| R7.5 Worker uses the minified HEIC                                                                | Collector in `worker.plugins`, the no-bundled-LGPL rule, and exactly one heic file (C3, C8).                                                                                                                                                                                                           |
| R7.6 Classifier too permissive (MPL, WITH exceptions, bundles); MPL inventory                     | C1 deny-by-default and the exceptions list; C2 enforces parts. MPL inventory: in the mobile production closure the only MPL packages are `lightningcss` and `lightningcss-darwin-arm64` (build-time only, see Appendix A). Phase 2 prints the MPL report per part for web, server and desktop.         |
| R7.7 Gutter splitter breaks tables                                                                | E1 table-grid rule.                                                                                                                                                                                                                                                                                    |
| R7.8 Annotation-only edits vanish                                                                 | Held.                                                                                                                                                                                                                                                                                                  |
| R8.1a Nested dependencies missed                                                                  | The pnpm report includes nested packages (C6), and C5 closure applies.                                                                                                                                                                                                                                 |
| R8.1b An empty directory is accepted                                                              | Sentinels and the zero-npm-components rule (§1.5).                                                                                                                                                                                                                                                     |
| R8.1c A missing web manifest is skipped                                                           | `missing-inventory` and a missing notice manifest both fail (§1.5).                                                                                                                                                                                                                                    |
| R8.1d Allowlist versions not exact                                                                | C2.                                                                                                                                                                                                                                                                                                    |
| R8.1e String-search wiring test                                                                   | C4 and C14.                                                                                                                                                                                                                                                                                            |
| R8.2a PDF name escapes                                                                            | Held.                                                                                                                                                                                                                                                                                                  |
| R8.2b Fail closed on structural failure                                                           | E2: fail closed for the whole document.                                                                                                                                                                                                                                                                |
| R8.3 Decode budget, unbounded loop, deadline, `startxref`, predictor, fuzz                        | Held, plus E3 (per-page, cache-agnostic budget; injected clock; fuzz termination).                                                                                                                                                                                                                     |
| R8.4 Nested transparency paints siblings twice                                                    | Held.                                                                                                                                                                                                                                                                                                  |
| R8.5a Expo bypasses the policy                                                                    | Metro guard, autolinking audit, lockfile audit, and the EAS hook (§1.3).                                                                                                                                                                                                                               |
| R8.5b lightningcss is build-time only                                                             | `buildTimeOnly`, verified by the Metro guard and autolinking (C9, C10, C11).                                                                                                                                                                                                                           |
| R8.5c Notices should list only what ships                                                         | §1.7: build-time-only packages are filtered from mobile notices; I2 allows a superset otherwise.                                                                                                                                                                                                       |
| R8.5d `expo export` stopped on the branding subpath                                               | Resolved on main by `df8364cf65` ("Let Expo's CommonJS config loader resolve the branding export"). No design element.                                                                                                                                                                                 |
| R8.6 lamejs source link must pin a commit; version matches the lockfile                           | `LgplPin.sourceUrl`, `version` and `integrity` (C8).                                                                                                                                                                                                                                                   |
| R8.7 Multi-word tables split                                                                      | E1: one classifier for line splitting and `twoColumns`.                                                                                                                                                                                                                                                |
| R9.1a The EAS action has no audit                                                                 | The `eas-build-post-install` preflight (C13, Q2).                                                                                                                                                                                                                                                      |
| R9.1b The native scan covers direct dependencies only                                             | Autolinking resolver output (C10).                                                                                                                                                                                                                                                                     |
| R9.1c Deleting the native scan or the guard left tests green                                      | C9, C10 and C4 are behavioural.                                                                                                                                                                                                                                                                        |
| R9.2a False failures on pnpm `.pnpm` paths                                                        | Moot: path parsing is deleted, and `owner.ts` walks to `package.json` (C9d).                                                                                                                                                                                                                           |
| R9.2b Unpaired maps accepted                                                                      | Moot: the source-map audit is deleted.                                                                                                                                                                                                                                                                 |
| R9.2c The guard caches before validating                                                          | Cache successes only (C9b).                                                                                                                                                                                                                                                                            |
| R9.3 Desktop typecheck TS6307                                                                     | §4 layout: `scripts/lib/third-party-licenses.test.ts` reverts to main; Papilot tests live in `papilot/scripts/licenses/`, which `apps/desktop/tsconfig.json` (`../../scripts/lib`) doesn't reach. Assembly tests stay next to their scripts (`scripts/*.test.ts`, covered by `scripts/tsconfig.json`). |
| R9.4a A directory without `package.json` passes                                                   | C5 closure: files outside pnpm-reported package directories are unclaimed.                                                                                                                                                                                                                             |
| R9.4b The web wiring test built the plugin directly                                               | C4 on the real config.                                                                                                                                                                                                                                                                                 |
| R9.5 In-column table; three columns reported as two                                               | E1 (F-RO-3, F-RO-4d).                                                                                                                                                                                                                                                                                  |
| R9.6 Unresolved `/Kids` entry skipped                                                             | E2.                                                                                                                                                                                                                                                                                                    |
| R9.7 Wall-clock guard untested                                                                    | E3 injected-clock test.                                                                                                                                                                                                                                                                                |
| R9.8 lamejs readability; a padded module passes                                                   | `LgplPin.files` (C8).                                                                                                                                                                                                                                                                                  |
| R9.9 Keep the raster alpha assertion                                                              | Held (alpha 127 vs 255 at the overlap).                                                                                                                                                                                                                                                                |
| R10.1 Map pairing spoofable                                                                       | Moot.                                                                                                                                                                                                                                                                                                  |
| R10.2 heic stubbed with the notice emptied, and the audit passed                                  | §1.6 (C8).                                                                                                                                                                                                                                                                                             |
| R10.3 EAS hook fails on four iOS profiles (`SOURCEMAP_FILE`)                                      | Moot: the map steps and the `eas.json` `SOURCEMAP_FILE` change are reverted. The preflight doesn't depend on a bundle and runs for every profile.                                                                                                                                                      |
| R10.4 Two-column depends on similar widths                                                        | E1 (no width ratio; F-RO-1 sweep).                                                                                                                                                                                                                                                                     |
| R10.5 `/Kids` order dependence                                                                    | E2: whole-tree validation before any metadata; both sibling orders (F-PT-3).                                                                                                                                                                                                                           |
| R10.6a Relative `.pnpm` paths                                                                     | Moot.                                                                                                                                                                                                                                                                                                  |
| R10.6b Windows `.cmd` passed to `execFile`                                                        | `process.execPath` plus the JS entry (C10, mocked `win32`).                                                                                                                                                                                                                                            |
| R10.7a Surviving mutation: EAS audit command                                                      | C13.                                                                                                                                                                                                                                                                                                   |
| R10.7b Surviving mutation: resolver results discarded                                             | C10 (MPL only in the resolver output).                                                                                                                                                                                                                                                                 |
| R10.7c Surviving mutation: clock read on the first tick only                                      | E3.                                                                                                                                                                                                                                                                                                    |
| R10.8 Revert proof for the wiring tests                                                           | C14 is behavioural, and the §1.8 replay table applies.                                                                                                                                                                                                                                                 |
| R11-1 Delete the post-build mobile source-map audit                                               | §4 deletion list (`:2486–2593`, `:2864–3196`, `:3244–3494`, `audit-mobile-export.mts`, the `action.yml` map steps).                                                                                                                                                                                    |
| R11-2 Metro guard: real config, success-only cache, fixture MPL bundle, EAS loads the same config | Metro guard (§1.3), C9, and C4 (`loadConfig` from `apps/mobile`, the same loader `expo export:embed` uses during EAS native bundling). The hook point is in Q1.                                                                                                                                        |
| R11-3 Autolinking audit for every profile                                                         | §1.3 and C10.                                                                                                                                                                                                                                                                                          |
| R11-4 Lockfile audit                                                                              | §1.3 and C11.                                                                                                                                                                                                                                                                                          |
| R11-5 The EAS action runs (3) and (4) before the build                                            | The `eas-build-post-install` preflight (Q2).                                                                                                                                                                                                                                                           |
| R11 Production line count                                                                         | §4.                                                                                                                                                                                                                                                                                                    |
| R11 HIGH: truncated LGPL notices (`:2062`, `:2282`)                                               | `noticeSha256` derived from the tarball (§1.6, C8 `truncated-notice`).                                                                                                                                                                                                                                 |
| R11 MEDIUM: short right column (`pdf.ts:463`)                                                     | E1 drops the 25% rule (F-RO-1 includes 612 pt, 12 rows, right column 162 → 144).                                                                                                                                                                                                                       |
| R11 MEDIUM: `/Count 2` with one leaf (`pdfInspect.ts:1371`)                                       | E2 `count-mismatch` (F-PT-1).                                                                                                                                                                                                                                                                          |
| R11 MEDIUM: Windows `.cmd` survivor                                                               | C10 mocked-`win32` spawn assertion.                                                                                                                                                                                                                                                                    |
| R11 Desktop `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE`                                     | §5.                                                                                                                                                                                                                                                                                                    |
| R11 Web wiring test times out at 60 s                                                             | Deleted. Replaced by C3 (a fixture build of about 1 s) and C4 (`resolveConfig`, no build).                                                                                                                                                                                                             |
| R11 Revert proof must be behavioural                                                              | §1.8 replay table.                                                                                                                                                                                                                                                                                     |
| Outstanding: EAS approves a map without its shipped bundle                                        | **Moot, confirmed.** The `action.yml` map steps, `audit-mobile-export.mts` and `write/verifyMobileBundleAuditManifest` (`:3113–3196`) are all deleted. No step consumes a map.                                                                                                                         |
| Outstanding: the map audit accepts invalid mappings and missing sources                           | **Moot, confirmed.** `validateSourceMapMappings` and `auditMobileSourceMapFile` (`:2864–3112`) are deleted.                                                                                                                                                                                            |
| Outstanding: valid Metro exports fail with an external pnpm virtual store                         | **Moot.** No path parsing remains, and `owner.ts` works on `realpath` for any store location (C9d).                                                                                                                                                                                                    |
| Outstanding: surviving map-digest mutation                                                        | Moot.                                                                                                                                                                                                                                                                                                  |

## 3. Engine correctness plan

### 3.1 Reading order (E1)

**Today.** There are two classifiers with different criteria:

- `isTwoColumnLayout` (`pdf.ts:358–389`) requires at least 5 words and a width above 25% of the page, and rejects rows that cross the centre.
- `splitLinesByAlignedGutters` (`:411–638`) requires both sides to exceed 25% of the page width (`:463`), the gap centre to sit within 0.3–0.7 of the page width, at least 5 words per side, and side balance of at least 0.4.

`PdfPage.side`, `column` and `columnBounds` (`:1249–1268`) split at the page middle. The width-ratio rule is what merges the short right column.

**Model.** The model is computed once per page. `lines`, `twoColumns`, `side`, `columnBounds` and `spanning` all derive from it.

```ts
type ColumnModel =
  | { readonly kind: "single" }
  | { readonly kind: "two" | "multi"; readonly bands: ReadonlyArray<Band> };
type Band =
  | { readonly kind: "spanning"; readonly y0: number; readonly y1: number }
  | {
      readonly kind: "columns";
      readonly y0: number;
      readonly y1: number;
      readonly gutters: ReadonlyArray<Gutter>;
    };
interface Gutter {
  readonly x0: number;
  readonly x1: number;
  readonly supportRows: number;
}
```

**Algorithm.** All thresholds are in em. The em is the median font size weighted by character count. LaTeX's `\columnsep` defaults to 10 pt (about 1 em), and inter-word glue is about 0.33 em plus stretch.

1. **Rows.** Cluster words by baseline: |Δbaseline| ≤ 0.3 em, with font sizes within 20% of each other.
2. **Free space.** Each row's free intervals are the complement of its word boxes within the text block [L, R]. Keep intervals at least `gMin` = 0.5 em wide. Word boxes are used, not fragments, so an underfull line with wide spaces never "crosses" a gutter.
3. **Channels.** Sweep top to bottom. A channel's x-interval is intersected with each row's free space and continues while the intersection is at least `gMin`. A row with no words near the channel, such as an empty row beside a short column, leaves it open. A row whose word box intersects the channel ends it; that row is a _crossing row_.
4. **Evidence.** For a channel:
   - **Support rows _S_:** rows with words on both sides.
   - **Alignment:** at least 70% of the left edges just right of the channel lie within ±0.25 em of their mode, and the rest lie within 3 em of it (paragraph indents).
   - **Prose side:** at least max(3, 0.3·|S|) support rows have a _single_ fragment adjacent to the channel, with at least 3 words and a width of at least 0.6 × the side's extent within the band. Fragments split at gaps larger than max(0.6 em, 2.5 × the row's median word gap).
5. **Accept a gutter** if and only if |S| ≥ 3, the right side is aligned, and both sides are prose. There is **no width ratio, no centre window and no balance requirement**.
6. **Table grid.** Two or more channels whose y-overlap is at least 0.8 of the shorter one, with cells that fail the prose test, form a table region and are never split. A single channel with a non-prose side is a local internal gap and isn't split either. That covers an in-column table: the page gutter still has prose on both sides, so it is accepted.
7. **Bands.** Crossing rows form `spanning` bands: titles, abstracts, `figure*` captions and `table*`. The bands between them are `columns` bands with their own gutters.
8. **Kind.** `two` if every column band has exactly one gutter. `multi` if any band has two or more. Otherwise `single`.
9. **Lines.** A PDFium line is split only at accepted gutters. Reading order goes band by band, and column by column within each band.
10. **API.**
    - `twoColumns` = `kind === "two"`.
    - `side(rect)` uses the gutter of the band containing `rect`.
    - `columnBounds(c)` is [band L, gutter.x0] for the left column and [gutter.x1, band R] for the right.
    - `spanning(rect)` is true when the rect lies in a spanning band or crosses the gutter.
    - For `multi`, lines are still split in column order, but consumers (`locate.ts`, `inline.ts`, `align.ts`, `effects.ts`, `round.ts`) get single-column semantics: `twoColumns = false` and `column() = 0`. See Q6.

**Cost.** O(rows × words) per page. Budget: the compare/render median stays at or below 215 ms (it is about 205 ms today).

**Known ambiguity, documented.** On a single-column page, a two-column table whose cells are long, justified prose (`p{}` columns) satisfies the gutter rules and is read in column order. A fixture pins this behaviour.

**Fixtures.** Everything is generated by the shared `@cantoo/pdf-lib` helper, except F-RO-6.

| Family                             | Cases                                                                                                                                                                                                                                                                                                                                                           | Expected                                                                                             |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| F-RO-1 Parametric two-column sweep | 612×792 page. Courier 10 pt and Times 9/10/12 pt. Gutter ∈ {8, 10, 12, 15, 20, 30} pt. Left width ∈ {144, 162, 200, 240}. Right width ∈ {100, 144, 162, 240}. Rows ∈ {3, 6, 12, 40}. Right column shorter than the left. Row-wise and column-wise content-stream order. Includes the reviewer's exact case: 612 pt, 12 aligned rows, right column 162 → 144 pt. | `kind: "two"`; 2 × rows lines in column order.                                                       |
| F-RO-2 Spanning                    | A title and abstract spanning above two columns; a `figure*` caption mid-page; a `table*` at the top.                                                                                                                                                                                                                                                           | Bands in order; columns inside each band.                                                            |
| F-RO-3 Three columns               | An ACM-style layout of 3 × 160 pt.                                                                                                                                                                                                                                                                                                                              | `multi`; column order; `twoColumns === false`.                                                       |
| F-RO-4 Tables                      | (a) single-column page with 2-, 3-, 4- and 8-column tables using one-word cells; (b) multi-word cells ("Control group A", "Pass with notes"); (c) numeric, right-aligned; (d) a table in 8 of the 12 left-column rows of a two-column page; (e) a page containing only a table.                                                                                 | (a–c, e): no split, rows intact (9 lines, not 33 or 17). (d): page gutter accepted, 24 column lines. |
| F-RO-5 Negative controls           | Single-column prose with underfull and loose lines; display math with wide spacing; `lineno` margin numbers; a description list with a label column; the two-column `p{}` table.                                                                                                                                                                                | `single` with no split, except for the documented `p{}` case.                                        |
| F-RO-6 Real pdfLaTeX               | `article` with `twocolumn`, `IEEEtran`, `acmart` sigconf. Small committed PDFs with their `.tex` sources.                                                                                                                                                                                                                                                       | Column order matches a hand-checked transcript.                                                      |
| F-RO-7 Metamorphic (seeded)        | Translation and uniform scale (model unchanged); mirror (gutter count unchanged); widening the gutter never turns `two` into `single`; narrowing one column while keeping at least 3 words per line never changes `kind`; permuting stream order.                                                                                                               | Invariant holds.                                                                                     |

Mutation that must be killed: `width-ratio-25pct`, which restores `:463`. F-RO-1 at 144 pt fails.

### 3.2 Structural inspection (E2)

**Today.** `ensurePageTree` (`pdfInspect.ts:1325–1377`) parses `declaredCount` but never compares it with `leafTotal`. It runs lazily on the first `inspectPage`.

```ts
type PageTree =
  | { readonly ok: true; readonly leaves: ReadonlyArray<PdfRef> }
  | {
      readonly ok: false;
      readonly reason:
        | "missing-root"
        | "bad-node-type"
        | "non-ref-kid"
        | "unresolved-kid"
        | "cycle"
        | "duplicate-leaf"
        | "count-mismatch"
        | "root-count-vs-pdfium"
        | "depth"
        | "budget"
        | "page-box-mismatch";
    };
```

- **Eager validation.** The tree is validated once, eagerly, when `PdfDocument` opens (`pdf.ts:1403`), under a budget for the document. This happens before any page metadata can be exposed.
- **Rules:**
  - every node's `/Type` is `Pages` or `Page`;
  - `/Kids` contains only indirect references, and each one resolves;
  - a visited set keyed by (obj, gen) detects cycles;
  - a set of leaves detects duplicate leaves;
  - every `Pages` node has an integer `/Count` ≥ 0 that equals its subtree's leaf count, checked at every depth;
  - depth is at most 64;
  - `leaves.length` equals `FPDF_GetPageCount` (`pdf.ts:1426`).
- **Agreement with PDFium.** The first time page _i_ loads, the inspector's inherited MediaBox, CropBox and `/Rotate` for `leaves[i]` must equal PDFium's `FPDFPage_GetMediaBox`, `GetCropBox` and `GetRotation` (`pdfiumRuntime.ts:183–199`) within 0.01 pt. This uses handles that are already open, so it costs no extra page loads. It catches any mismatch between the leaf order and PDFium's index lookup, which uses `/Count` to skip subtrees.
- **Failure.** Any failure applies `failClosedMetadata()` (`allUnicodesAmbiguous: true, hasBlendModes: true`) to **every page** of the document. Correctness is preserved; only performance degrades.

**Fixtures (F-PT).** `pdf-lib` writes raw objects.

| Fixture | Case                                                                                                                       |
| ------- | -------------------------------------------------------------------------------------------------------------------------- |
| F-PT-1  | Root `/Count 2` with one valid leaf. This is the reviewer's case.                                                          |
| F-PT-2  | A count mismatch on an intermediate node at depth 2, while the root count is consistent.                                   |
| F-PT-3  | `/Kids [3 0 R 99 0 R]` and `[99 0 R 3 0 R]`. Both orders must fail.                                                        |
| F-PT-4  | A kid that isn't a reference.                                                                                              |
| F-PT-5  | A cycle back to an ancestor.                                                                                               |
| F-PT-6  | The same leaf reachable twice.                                                                                             |
| F-PT-7  | Depth 65.                                                                                                                  |
| F-PT-8  | A box mismatch: a tree whose count-guided PDFium lookup disagrees with the leaf order.                                     |
| F-PT-9  | Positive control: a valid, deep, balanced tree. The 1,323-page manual must come back `ok`, with no performance regression. |

Mutation that must be killed: `skip-count-compare`.

### 3.3 Budgets and deadline semantics (E3)

**Today:**

- `DEFAULT_MAX_INSPECT_MS = 250`;
- `DEFAULT_MAX_INSPECT_STEPS = 100_000`;
- `MAX_TOTAL_DECODED_BYTES = 4 MiB`, shared across the document, so results depend on the order in which pages were inspected;
- `tickGuard` reads the clock on step 1 and then on every 16th step.

```ts
interface InspectBudget {
  readonly maxSteps: number;
  readonly maxDecodedBytes: number;
  readonly deadlineMs: number;
  readonly now: () => number;
}
```

- **Per-page budgets.** Each `inspectPage` gets a fresh budget, and page-tree validation has its own. The shared object cache stores `{value, cost: {steps, bytes}}`, and every reuse charges that cost again. The result for page _i_ then doesn't depend on which pages were inspected earlier: the cache saves time, not budget.
- **Monotonic.** Exhausting any budget makes that page fail closed, never "trusted". The wall clock is a backstop. It is the only non-deterministic input, and it can only move results _towards_ fail-closed. Tests inject `now`.
- **Clock cadence.** The clock is read at the first tick and then every 16 steps.

**Tests:**

1. **Clock.** The injected clock returns t0 on the first read and t0 + deadline + 1 on every later read. Inspection must fail closed within 16 more steps. This kills `clock-first-tick-only`.
2. **Order independence.** Inspecting pages 0..n and n..0 yields identical metadata.
3. **Fuzz.** Seeded byte flips and truncations of the fixtures must terminate within `maxSteps`, never throw, and stay within the decode budget.

### 3.4 Probe (E4)

**Today:**

- `PdfProbeResult` has only `ok: true`;
- `assertPdfProbeResult` defaults `minPages = 1` and `minTextLength = 1` (`pdfProbeWorker.ts:98`);
- a `skipSynctex` option exists (`:27`);
- the spawner uses a 30 s timeout with `ELECTRON_RUN_AS_NODE=1`.

```ts
type PdfProbeResult =
  | { readonly ok: true; readonly report: ProbeReport }
  | {
      readonly ok: false;
      readonly failures: ReadonlyArray<ProbeFailure>;
      readonly report: Partial<ProbeReport>;
    };
interface ProbeReport {
  readonly pageCount: number;
  readonly textSha256: string;
  readonly png: { readonly width: number; readonly height: number; readonly darkPixels: number };
  readonly synctex: {
    readonly forward: { readonly page: number; readonly x: number; readonly y: number };
    readonly inverse: { readonly file: string; readonly line: number };
  };
  readonly assets: ReadonlyArray<{
    readonly id: string;
    readonly resolvedPath: string;
    readonly sha256: string;
  }>;
  readonly timingsMs: { readonly wall: number; readonly worker: number };
}
```

- **Golden fixture.** `papilot/packages/engine/probe-fixture/` holds a PDF, its `.synctex.gz` and `probe.expected.json`. Comparison is exact, except that the dark-pixel count may differ by up to 1%.
- **No escape hatches.** `skipSynctex` and the `min*` defaults are removed.
- **Artifact-rooted assets.** Assets must resolve inside the `--artifact-root` passed by the caller, and each one's sha256 must equal the staged file's. Resolving into the checkout fails, which closes the round 1 workspace-`mupdf` hole.
- **Deadline.** Exit code 0 means `ok` and nothing else. The 30 s process deadline yields `{ok: false, failures: ["timeout"]}`: a deadline is always a failure, never a pass.
- **Four modes.** Source, packed CLI extracted outside the checkout, SEA, and Electron. The script asserts that all four reports are equal, apart from paths and timings.

Fixtures that must fail: a missing synctex sidecar; a corrupt PNG signature; `pdfium.wasm` resolved from the checkout; zero synctex matches. Mutation: `probe-ok-on-missing-sidecar`.

## 4. Simplicity: deletions and line targets

**Upstream files.** Today they carry ≈3,700 production lines; the target is about 70.

| Path                                          | Today (branch vs main) | Target           | Action                                                                       |
| --------------------------------------------- | ---------------------- | ---------------- | ---------------------------------------------------------------------------- |
| `scripts/lib/third-party-licenses.ts`         | 4,178 (main 1,078)     | 1,078, zero diff | Revert to main.                                                              |
| `scripts/lib/third-party-licenses.test.ts`    | 1,609 (main 114)       | 114              | Revert to main.                                                              |
| `scripts/build-license-wiring.test.ts`        | 838                    | 0                | Delete; replaced by C3, C4 and C14.                                          |
| `apps/mobile/scripts/audit-mobile-export.mts` | 173                    | 0                | Delete.                                                                      |
| `.github/actions/eas-local-build/action.yml`  | +14                    | 0                | Revert the map steps.                                                        |
| `apps/mobile/eas.json`                        | +2/−1                  | 0                | Revert `SOURCEMAP_FILE`.                                                     |
| `apps/mobile/package.json`                    | +2/−1                  | +1               | Revert the audit in `eas-build-on-success`; add `eas-build-post-install`.    |
| `apps/mobile/metro.config.js`                 | +29/−8                 | ≈ +8             | Guard import, `processModuleFilter`, and the build-time-only notice filter.  |
| `apps/web/vite.config.ts`                     | +80/−1                 | ≈ +10            | Import the Papilot plugins; register them in `plugins` and `worker.plugins`. |
| `apps/server/vite.config.ts`                  | +26/−1                 | ≈ +8             | Collector plus a gate call.                                                  |
| `apps/server/scripts/cli.ts`                  | +126/−82               | ≈ +10            | Gate calls for the dist and the SEA input.                                   |
| `scripts/build-cli-archive.ts`                | +22/−2                 | ≈ +8             | Gate call; the libatomic return value.                                       |
| `scripts/build-desktop-artifact.ts`           | +118/−45               | ≈ +20            | Gate call, the stage pnpm inventory, and `--no-frozen-lockfile` (§5).        |
| `scripts/lib/cli-assets.ts`                   | +4/−2                  | +4               | Keep (`.wasm` and `.LICENSE` in SEA assets).                                 |
| `third-party-copyleft-allowlist.json`         | 41                     | 0                | Move to `papilot/scripts/licenses/policy.json`.                              |
| `scripts/licenses/*.LICENSE` (3 files)        | —                      | 0                | Move to `papilot/licenses/`; the notices are regenerated by `pin-lgpl.ts`.   |
| `third-party-licenses.config.json`            | +65                    | ≈ +50 (data)     | Paths updated to `papilot/licenses/`.                                        |

**Deleted from `third-party-licenses.ts`** (lines at `5cb00cd755`):

- `16–26`: hardcoded pins, which move to `pins.json`.
- `32–60`: `normalizeLgplNoticeText`, `expoStringToUuid` and `MobileBundleAuditPair`.
- `1197–1474`: the SPDX classifier, which _moves_ to `policy.ts` (trimmed to about 220 lines).
- `1476–1581`: `assertNoCopyleftLicenses` with its notice regex, replaced by `decide()`.
- `1583–1714`: `isPlatformSiblingOfParent` and `readLockfileOverrides` (a regex parse of `pnpm-lock.yaml`).
- `1809–4178`, about 2,370 lines, the entire audit block:
  - `isPinnedLgplSourceUrl`, `isCopyleftNoticeText`, `KNOWN_WEB_PACKAGE_WASM_OWNERS` and `isKnownWebWasmAsset`, `resolveInstalledPackageDir`;
  - `auditWebArtifactDir`, `auditSingleStagedPackage` and `auditStagedNodeModules`;
  - the source-map path parsers and `discoverMobileNativePackageRoots` (including its fallback walk);
  - Hermes pairing, `validateSourceMapMappings` and `auditMobileSourceMapFile`;
  - the mobile audit manifests, `auditMobileNativeAndLocalModules`, `auditMobileExportDir`, `auditMobileNativeModulesOnly` and `auditMobileBuildSourceMap`;
  - `createMobileBundleLicenseGuard`, which is rewritten without its early return or name exemptions;
  - `auditShippedArtifactDir`, `auditShippedLicenses` and the branch's changes to `thirdPartyLicensesPlugin`.

  `resolveExpoAutolinkingEntry` survives as about 30 lines inside `mobile.ts`.

**New Papilot modules** (`papilot/scripts/licenses/`), about 1,270 production lines in total:

| Module                | Lines | Contents                                                                         |
| --------------------- | ----- | -------------------------------------------------------------------------------- |
| `policy.ts`           | ≈300  | `classify`, `decide`, loading of `policy.json`                                   |
| `owner.ts`            | ≈70   | `ownerOf`, workspace detection                                                   |
| `rolldown.ts`         | ≈140  | `licenseInventoryPlugin` for Vite main and worker pipelines and the server build |
| `lgplAsset.ts`        | ≈70   | `verbatimLgplAssetPlugin` (moved)                                                |
| `pnpm.ts`             | ≈110  | Stage and filter reports; fail closed                                            |
| `gate.ts`             | ≈220  | `auditArtifact`: closure, policy, notices, sentinels                             |
| `lgpl.ts`             | ≈90   | I3                                                                               |
| `mobile.ts`           | ≈200  | Metro guard, autolinking, lockfile                                               |
| `mobile-preflight.ts` | ≈40   | Entry point for the EAS hook                                                     |
| `pin-lgpl.ts`         | ≈80   | Maintainer tool and pin test                                                     |

Papilot license code drops from about 3,700 to about 1,270 lines (−65%). License tests drop from about 2,330 added lines to about 900.

**Engine changes:**

- `pdf.ts`: `isTwoColumnLayout`, `findAlignedInternalGutterX` and `splitLinesByAlignedGutters` (`:358–638`, about 280 lines) become `render/columns.ts` (about 250 lines, one classifier).
- `pdfInspect.ts`: `ensurePageTree` is rewritten in place, adding about 40 lines.
- `pdfium-regressions.test.ts` (1,519 lines, organized by review round) is split by behaviour into `readingOrder`, `pageTree` and `inspectBudget` test files. No assertion is dropped, and the 292 tests stay green.

## 5. Desktop staged-install failure

**Status.** Not reproduced, because the run was blocked. Throughout this task, `pgrep -x pnpm` returned PIDs 4046 and 95011. Both were `pnpm install --frozen-lockfile --store-dir /Volumes/iOS-Dev/Projects/pnpm-store` processes in uninterruptible disk wait (state `U`) for more than 35 minutes. They weren't started by this task, and the rules forbid killing them. So no install was run, frozen or otherwise.

**Static evidence.** The failure doesn't come from this branch, and I expect it on main too.

1. **The stage inputs are identical to main's.** `git diff --stat origin/main HEAD` reports no changes for any of: `apps/server/package.json`, `apps/desktop/package.json`, `pnpm-workspace.yaml`, `patches/`, `package.json` and `scripts/lib/cli-external-packages.ts`. The result is the same against the merge base `df8364cf65`.
2. **The install itself is identical.** The branch's only change to the install is extracting it into `installAndAuditDesktopStage`. The command (`vp install --prod`, `STAGE_INSTALL_ARGS` at `:986`), the cwd (`stageAppDir`) and the manifest inputs are unchanged.
3. **The stage never has a lockfile**, on the branch or on main. A case-insensitive search for `lockfile`, `frozen` and `pnpm-lock` finds nothing in `scripts/build-desktop-artifact.ts` on either side. The stage `pnpm-workspace.yaml` (`createStageWorkspaceConfig`, `:1593`) makes the stage its own workspace root.
4. **The stage manifest copies `packageManager: "pnpm@12.26.0"`** (branch `:4245`, main `:4145`). That has been true since 2026-06 (`b440dd1812`). Main moved to pnpm 12 on 2026-10-21 (`f4a3843a1c`).
5. **pnpm 12.26.0 is a Rust binary.** In its strings, `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` sits in `pnpm/crates/env-installer/src/install_config_deps.rs`, next to the message _"Cannot update packageManagerDependencies with "frozen-lockfile" because the lockfile is not up to date"_. With `packageManager` set and no lockfile, frozen mode therefore fails with this error rather than `ERR_PNPM_NO_LOCKFILE`.
6. **pnpm forwards settings from its command line to scripts it runs as `pnpm_config_*` variables.** I observed `pnpm_config_verify_deps_before_run=false` reaching a script in a scratch package. That was a `pnpm run`, not an install. The binary also honours `PNPM_CONFIG_WORKSPACE_DIR` and `npm_config_workspace_dir`. So a frozen setting on the outer command (`--frozen-lockfile`, `pnpm_config_frozen_lockfile`, or a CI default) reaches the stage's `vp install --prod`.
7. **Upstream CI doesn't set frozen mode for the stage.** `release-desktop.yml` sets only `pnpm_config_cache_dir`, `store_dir` and `prefer_offline` (`:459–461`, `:598–600`). That fits with upstream releases passing. The likely trigger is an explicit frozen/offline policy in the reviewer's environment, which this repo's install rules require. I haven't verified whether pnpm 12 also defaults to frozen when `CI=true`.

**Conclusion.** Pre-existing, and dependent on the environment. It should reproduce on origin/main whenever frozen mode reaches the stage install. This branch doesn't cause it.

**Repro to run once `pgrep -x pnpm` is empty.** These are frozen and offline, so they comply with the install rules. Each step runs in a scratch directory and on both trees.

```sh
# Minimal mechanism (expect ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE; without "packageManager" expect ERR_PNPM_NO_LOCKFILE):
mkdir stage && cd stage
printf '{"name":"s","private":true,"packageManager":"pnpm@12.26.0","dependencies":{"is-number":"7.0.0"}}' > package.json
printf 'packages: []\n' > pnpm-workspace.yaml
pnpm install --prod --offline --frozen-lockfile
# Full path, both trees (branch worktree and an origin/main worktree next to it):
pnpm_config_frozen_lockfile=true node scripts/build-desktop-artifact.ts --platform mac --arch arm64 --keep-stage
```

**Recommended fix for phase 2.** This is a one-line, ledgered upstream patch.

- The stage install passes `--no-frozen-lockfile` explicitly. The stage has no lockfile by construction, so frozen mode can't be satisfied, and making the setting explicit removes the dependence on the environment. A command-line flag overrides an inherited `pnpm_config_frozen_lockfile`.
- The gate audits the stage's _own_ generated lockfile through `pnpm licenses list` in `stageAppDir` (§1.3).
- Deriving the stage lockfile from the root lockfile is Q5.

## 6. Open questions

| #   | Question                                                                                                                                                                                                    | Why it changes the design                                                                                                                                                                                                                                                                                                                                                                                                    | Recommendation                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | Should the Metro guard hook `serializer.processModuleFilter` or `resolver.resolveRequest`? The directive says "resolver".                                                                                   | Expo's `withMetroResolvers` calls the user's `resolveRequest` first, but resolution never sees the prelude or polyfills (`getPolyfills`, `getModulesRunBeforeMainModule`). `processModuleFilter` is passed through by Expo (`withExpoSerializers.js:183`) and runs for every serialized module. Wrapping `customSerializer` instead risks recursion through `unwrapOriginalSerializer`.                                      | **`processModuleFilter`**, which throws, the same point the branch already uses. It enforces the directive's intent ("any copyleft in the bundle fails the build") over everything that ships.                                            |
| Q2  | Should the mobile preflight (autolinking and lockfile) run as an EAS action step before `eas build`, or in the `eas-build-post-install` hook?                                                               | `eas build --local` copies the repo to its own working directory and installs there. An action step audits the checkout's install, which is a _different_ tree from the one being built. The hook runs on EAS's own install, before native compilation and JS bundling, for every profile, and also for cloud and manual local builds. The branch's `eas-build-on-success` failures prove that local builds run these hooks. | **The hook.** The action needs no extra step. C13 executes the hook command.                                                                                                                                                              |
| Q3  | Should the full SPDX LGPL-3.0 and GPL-3.0 texts be appended to an LGPL notice when the tarball LICENSE lacks them? heic-to's LICENSE is a three-paragraph preamble; the lamejs notice already appends both. | It changes the content of the heic-to notice and `noticeSha256`. LGPL-3.0 §4(b) requires the combined work to be accompanied by copies of the GPL and the LGPL.                                                                                                                                                                                                                                                              | **Yes, for both packages**, generated by `pin-lgpl.ts` from the vendored SPDX texts at v3.28.0, which are themselves pinned.                                                                                                              |
| Q4  | Native transitive dependencies (CocoaPods, Maven, SPM) aren't covered by the three mobile checks.                                                                                                           | The direction change defines mobile native coverage as autolinking, which lists packages, not the pods or AARs they pull in.                                                                                                                                                                                                                                                                                                 | **Document the residual risk now.** As a follow-up, add a check of the iOS `Pods/Target Support Files/*/*-acknowledgements.plist` and of Gradle dependency licenses in the same hook. It is not part of phase 2.                          |
| Q5  | The desktop and CLI stages resolve their dependencies independently of the root lockfile.                                                                                                                   | The source of truth for server-runtime-deps becomes the stage's generated lockfile, not the root one. Versions in the stage can also drift from the root.                                                                                                                                                                                                                                                                    | **Phase 2:** `--no-frozen-lockfile` plus a gate on the stage's own report. **Follow-up (upstream concern):** derive the stage lockfile from the root lockfile (`pnpm deploy`-style), so that the stage install can be frozen and offline. |
| Q6  | Should three columns be split, with `twoColumns = false`, or left unsplit?                                                                                                                                  | It changes what the `multi` kind means to consumers.                                                                                                                                                                                                                                                                                                                                                                         | **Split.** The reading order is correct, and consumers keep single-column semantics. The reviewer accepted "don't misreport" as the minimum.                                                                                              |

## Appendix A: Spikes

None of this is committed. The spike files were in the session scratchpad.

**Vite 8.4 / Rolldown, vite-plus 1.9.0:**

- `OutputChunk.moduleIds` exists.
- `OutputAsset.originalFileNames` exists; the web config already uses it at `vite.config.ts:755`.
- The main pipeline doesn't see worker modules. Worker outputs appear in the main bundle as assets with empty `originalFileNames`.
- Assets under the inline limit become data URIs, which remain visible through module ids (`?url`).
- A plugin is therefore needed in both `plugins` and `worker.plugins`.

**pnpm 12.26.0:**

- `pnpm licenses list --json --prod --filter ./apps/mobile` returns 681 packages. Not plainly permissive:
  - `MPL-2.0`: `lightningcss@1.33.0` and `lightningcss-darwin-arm64@1.33.0`;
  - `(BSD-3-Clause OR GPL-2.0)`: `node-forge@1.4.3`, which passes through the permissive branch;
  - `Unknown`: three first-party `file:` native modules (`apps/mobile/modules/t3-{highlights,review-diff,terminal}`);
  - lowercase `apache-2.0`.
- `pnpm list --prod --json --depth Infinity --lockfile-only` works.
- `vp pm licenses list --json -- --prod` passes its arguments through to pnpm. When the package manager isn't pnpm it prints a warning and exits 0, so the wrapper must fail closed on empty output.

**pnpm environment forwarding and the error site:** see §5, items 5 and 6.

**Metro and Expo, from reading the source** (@expo/metro-config 58.0.23, metro 0.87.1):

- `withMetroResolvers` invokes the user's `resolveRequest` first.
- `Server.build` (`Server.js:205`) calls `customSerializer`.
- `createDefaultExportCustomSerializer` unwraps `config.serializer.customSerializer`, so wrapping it can recurse.
- `processModuleFilter` is passed through at `withExpoSerializers.js:183`.
