# Engine runtime: design and plan (phase 1, revision 2)

This is a design document only; no fixes are implemented. Line references are to `5cb00cd755` unless they say `main`, which means origin/main at `aff49c9054`.

Revision 2 answers the design review of `e753def218`. The review confirmed five elements, and they stay unchanged:

- inventories taken from the producing build tool;
- a single `decide()` policy;
- the 4-entry allowlist;
- deletion of the mobile source-map forensics;
- eager subtree `/Count` validation.

The rest is restructured around the review's guidance: **gate the final, assembled artifact of each target, with provenance carried from producer to output byte.**

The following policy is decided and not reopened:

- **No copyleft in shipped artifacts**, except exactly four allowlisted entries: `heic-to` (LGPL), `@breezystack/lamejs` (LGPL), `libatomic` and `libffmpeg`.
- **Build-time-only tools** pass by classification.
- **LGPL modules** ship verbatim and un-bundled.
- **MuPDF** stays out, and the PDF backend stays behind the engine's PDF adapter.
- **The engine LICENSE** keeps "Copyright (c) 2026 Cui Chen" above "Copyright (c) 2026 Papilot contributors".

## 0. Summary

1. **Targets, not stages.** Each shipped target defines its final tree, its required parts, and the hook that runs after the last write to it. Required parts are fixed by the target, not chosen by the caller. The targets are:
   - the web dist;
   - the server tree;
   - the SEA executable;
   - the CLI archive members;
   - the packaged Electron app (ASAR, unpacked files, Electron runtime and helpers);
   - the Windows server sidecar;
   - mobile, in embedded and dev-client profiles.
2. **Provenance ledger.** Every producer records `{path, owner, source, sha256}` for each output. Every later step that changes bytes records a typed transform, such as signing, fuses, patchelf or a branding overwrite. The final gate matches every member of the final tree by path and digest. So an unclaimed file, an untracked overwrite, a missing required part, or conflicting owners all fail.
3. **Ownership comes from real package roots** in the pnpm graph, including `file:` and `link:` roots and external virtual stores, never from the nearest `package.json`. A file under an unreported `node_modules/` segment is unowned. Unknown virtual ids and symlinks that escape the tree fail.
4. **Producers outside the inventories are now covered:**
   - the mobile WebView Vite build (`generate-device-stream.mts`);
   - Gradle runtime classpaths, including OkHttp;
   - CocoaPods, read from `Podfile.lock` and the acknowledgements;
   - vendored native compile inputs in first-party modules, such as `t3-highlights/Vendor`;
   - Cargo helpers;
   - the Electron dist;
   - the Node runtime inside the SEA;
   - libatomic, recorded from `dpkg-query`.
5. **Binaries don't inherit a wrapper's license.** Every npm package that ships a native or WASM binary needs an exact-version `nativePackages` declaration of what the binary embeds, as R5.5c requires.
6. **LGPL contract.**
   - The original `.tgz` is acquired and checked against the lockfile SRI before extraction.
   - Every file of the shipped LGPL package is pinned, including `lamejs.iife.js`.
   - The exact emitted notice value, after the generator's `.trim()`, and the exact `sourceUrl` are pinned.
   - Every notice representation is checked, and duplicate entries are rejected.
   - On mobile the contract is _absence_: both LGPL packages must fail there.
7. **Mobile.**
   - The Metro guard runs at both resolution and serialization, caching successes only per build and policy.
   - Native audits run in the build itself: a Gradle task, and an Xcode build phase installed by a config plugin, so a clean regeneration re-installs them.
   - The EAS `post-install` hook adds the lockfile closure audit after prebuild and `pod install`.
   - Release builds must rebundle; reused bundles are rejected.
   - Mobile notices include the shipped native components.
8. **Engine.**
   - One column classifier, worked through the R8 table, short-right-column and in-column-table fixtures, with explicit gutters.
   - The alignment test is mirror-symmetric, and column identity is carried as `{band, column}`.
   - Three-column pages stay unsplit.
   - Page identity uses `EPDFDoc_GetPageObjectNumberByIndex` before any trusted metadata is returned.
   - A job-level, cancellable budget sits on top of per-page logical budgets, with byte-capped caches.
   - The probe hashes the bytes it actually loads and converts every failure mode into `ok: false`.
9. **Desktop pnpm failure.** It is a pre-existing packaging issue, tracked separately; reproduction is still unverified because pnpm was busy again. A clean desktop build is a branch acceptance criterion. Recommendation: derive a frozen stage lockfile from the reviewed root resolution.
10. **No line-count or suite-time quotas.** Line counts are measured after one complete target works end to end. Release enforcement is proven by a single-fault matrix run through each target's real release entry.

## 1. License enforcement

### 1.1 Why ten rounds did not converge (unchanged findings, condensed)

| Root cause                   | Evidence at `5cb00cd755`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forensic reconstruction      | Source-map pairing (`third-party-licenses.ts:2486–2593`, `:2864–3196`); notice regexes (`:1883`, `:2282`); sniffing shipped code (`:3607`); grepping `build-cli-archive.ts` for `libatomic.so.1` (`:3912`).                                                                                                                                                                                                                                                                      |
| Several sources of truth     | Manifest walk, filesystem walk, source maps, hardcoded web subdirectories, `KNOWN_WEB_PACKAGE_WASM_OWNERS` (`:1938`).                                                                                                                                                                                                                                                                                                                                                            |
| Fail-open defaults           | Autolinking fallback walk (`:2726`); the guard returns early when it finds no package root (`:3495`); name exemptions for `@t3tools/` and `@papilot/`; a missing web manifest skips the audit.                                                                                                                                                                                                                                                                                   |
| Non-independent oracles      | The HEIC notice is compared with the installed file it was generated from (`:2062`); the lamejs notice is checked by regex (`:2282`).                                                                                                                                                                                                                                                                                                                                            |
| Gates on intermediate stages | The server gate runs in `writeBundle`, before `runServerBuild` copies `dist/client` and applies icon overrides (`apps/server/scripts/cli.ts:98`). The SEA gate runs before the bootstrap pack (`cli.ts:162`). The CLI gate runs after its own cleanup (`build-cli-archive.ts:218`). The desktop gate runs before electron-builder adds Electron, `extraResources`, unpacked natives and `afterPack` output (`build-desktop-artifact.ts:2873`). _This was revision 1's main gap._ |
| Upstream rewrite             | About 3,100 lines added to `scripts/lib/third-party-licenses.ts`, plus TS6307 through `apps/desktop/tsconfig.json`.                                                                                                                                                                                                                                                                                                                                                              |

### 1.2 Principle

There is **one gate per target. It runs on the final tree, after the last write, and compares every member against a provenance ledger written by the producers and the assembly steps.**

The gate infers nothing from file contents. Producers declare provenance, and the gate checks that the declarations cover the tree _exactly_, byte for byte. Each producer gates its own output for fast feedback, but only the final-tree gate is authoritative.

### 1.3 Targets: final tree, required parts, gate hook

Required parts are fixed per target and platform, independent of the caller. A missing part fails with `missing-part`. The CLI's "Web dist not found. Skipping client bundle" path (`cli.ts:108`) therefore becomes a failure for every target that requires `web-client`.

| Target                                                                                  | Final tree that is gated                                                                                                                                                                                                                                                                                                                              | Required parts, with location in the tree                                                                                                                                                                                                                                                                                                                                                                                                                                | Gate hook (after the last write)                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **web**                                                                                 | `apps/web/dist` after _all_ Vite hooks, including the branding plugin's `closeBundle` overwrites of `manifest.webmanifest` and the icons (`apps/web/vite.config.ts:569`)                                                                                                                                                                              | `web-client` at `.`                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A `closeBundle` hook with `{order: "post", sequential: true}` in the Papilot plugin, registered last.                                                                                                                                          |
| **server tree**                                                                         | `apps/server/dist` after `runServerBuild` has copied the web dist and applied the icon overrides                                                                                                                                                                                                                                                      | `server-bundle` at `.` (`bin.mjs` and `claude-history-worker` chunks); `runtime-assets` at `.` (`pdfium.wasm`, `synctex.wasm` and their `.LICENSE` files); `web-client` at `client/`                                                                                                                                                                                                                                                                                     | The end of `runServerBuild` (`cli.ts`). The `writeBundle` gate becomes producer-only.                                                                                                                                                          |
| **SEA executable** (`dist-exe/t3[-<target>]`)                                           | The bootstrap module graph (pack `"1"`), plus the **actual embedded asset map**: exactly the `cliAssets(cliAssetDir)` object passed to `seaConfig.assets`, filtered to `.mjs`, `.wasm` and `.LICENSE` (`scripts/lib/cli-assets.ts:6`), plus the Node runtime                                                                                          | `sea-bootstrap` (Rolldown graph); `sea-embedded` (each map entry → the file in the pack `"bundle"` ledger, or a runtime asset); `node-runtime@<engines.node>`                                                                                                                                                                                                                                                                                                            | The end of `runServerBuildExe`, after pack `"1"`. The config computes the asset map once and records it, so the ledger names the same object the SEA config embeds. Files in `cliAssetDir` that aren't in the map don't ship and aren't gated. |
| **CLI archive** (`.tar.gz` / `.zip`)                                                    | The **archive members**, after signing (mac codesign, win jsign) and patchelf                                                                                                                                                                                                                                                                         | `sea-executable` at `t3[.exe]`; `web-client` at `client/` (maps stripped); `resource-monitor` at `resource-monitor/` (Cargo producer); `server-runtime-deps` at `node_modules/` (stage graph captured before cleanup); `cli-native` at `lib/` (linux only: `libatomic.so.1` and `libatomic.so.1.LICENSE`)                                                                                                                                                                | After the archive is written: a single streaming pass over the archive computes a digest for each member and matches it against the assembly ledger.                                                                                           |
| **desktop** (per platform: `.app`, `win-unpacked`, `linux-unpacked`)                    | The packaged app tree in electron-builder's `afterSign`, before installers are built. This covers `app.asar` (listed and read with `@electron/asar`), `app.asar.unpacked/`, the Electron runtime including helper apps and locales, every `extraResources` entry, and `afterPack` output (`prepare-server-compile-cache.cjs`, `linux-after-pack.ts`). | `desktop-shell` (all seven pack configs in `apps/desktop/vite.config.ts:90–194`); `server-tree` (nested); `server-runtime-deps`; `electron-runtime` (dist zip identity, with `libffmpeg` at its platform path); `resource-monitor`; mac: `apple-speech`; linux: `kde-capture`, `hyprland-capture`, `browser-secret`, `gnome-extension`; win: `windows-sidecar`, plus `wsl-runtime` (a nested CLI archive) when bundled; `cursor-sdk-platform` (relocated stage packages) | electron-builder `afterSign` with `appOutDir`. A failure aborts the run before any installer is built. The installer wrappers are Q4.                                                                                                          |
| **windows-sidecar** (`resources/server.asar` + `.unpacked`)                             | The ASAR members and its unpacked natives                                                                                                                                                                                                                                                                                                             | `server-bundle`, `runtime-assets`, `server-runtime-deps` (hoisted stage)                                                                                                                                                                                                                                                                                                                                                                                                 | After `packWindowsServerAsar`. It is re-verified as a nested part of the desktop target.                                                                                                                                                       |
| **mobile, embedded profiles** (`preview`, `production`, `testflight`)                   | The Metro graph that gets serialized into the embedded bundle, the WebView producer's outputs, the resolved native graphs, and vendored native inputs                                                                                                                                                                                                 | `mobile-js` (Metro); `mobile-webview` (device-stream Vite producer); `mobile-native-android` (Gradle `releaseRuntimeClasspath`); `mobile-native-ios` (`Podfile.lock` and the Pods acknowledgements); `mobile-vendored` (first-party native module directories); `mobile-lockfile` (closure of the `apps/mobile` importer)                                                                                                                                                | In build: the Metro guard; the Gradle task (a `preBuild` dependency, installed by a config plugin); the Xcode build phase that runs before _Compile Sources_. Plus the EAS `eas-build-post-install` hook for the lockfile closure.             |
| **mobile, dev-client profiles** (`development`, `development-simulator`, `preview:dev`) | No embedded JS. Native graphs and vendored inputs only.                                                                                                                                                                                                                                                                                               | `mobile-native-*`, `mobile-vendored`, `mobile-lockfile`                                                                                                                                                                                                                                                                                                                                                                                                                  | The same in-build native checks and the same hook. JS is audited whenever Metro serves it, because the guard is in the config.                                                                                                                 |

**Nested targets.** When a target contains another target, it records the nested target's ledger digest and its final digest: the WSL runtime inside the Windows desktop app is a CLI archive, and the server tree sits inside desktop. The outer gate re-verifies the nested target's members.

### 1.4 Provenance model

```ts
type PartId =
  | "web-client"
  | "server-bundle"
  | "runtime-assets"
  | "sea-bootstrap"
  | "sea-embedded"
  | "node-runtime"
  | "server-runtime-deps"
  | "resource-monitor"
  | "cli-native"
  | "desktop-shell"
  | "electron-runtime"
  | "native-helper"
  | "cursor-sdk-platform"
  | "windows-sidecar"
  | "mobile-js"
  | "mobile-webview"
  | "mobile-native-android"
  | "mobile-native-ios"
  | "mobile-vendored"
  | "mobile-lockfile";

type ComponentRef =
  | { readonly kind: "npm"; readonly name: string; readonly version: string; readonly root: string } // real package root
  | { readonly kind: "declared"; readonly id: string; readonly version: string } // customNotices entry, with the recorded version
  | { readonly kind: "first-party"; readonly packageRoot: string } // workspace or file:/link: root inside the repo
  | { readonly kind: "maven"; readonly coordinate: string } // group:artifact:version
  | { readonly kind: "pod"; readonly name: string; readonly version: string }
  | { readonly kind: "crate"; readonly name: string; readonly version: string };

type Source =
  | {
      readonly kind: "module-graph";
      readonly producer: string;
      readonly moduleIds: ReadonlyArray<string>;
    } // Rolldown or Metro
  | { readonly kind: "file"; readonly path: string; readonly sha256: string } // repo or package file copied verbatim
  | { readonly kind: "package-file"; readonly root: string; readonly path: string } // file inside a pnpm-reported package root
  | {
      readonly kind: "dist-archive";
      readonly archive: string;
      readonly entry: string;
      readonly archiveSha256: string;
    } // Electron dist zip
  | {
      readonly kind: "system";
      readonly tool: "dpkg";
      readonly pkg: string;
      readonly version: string;
      readonly sourcePackage: string;
      readonly sourceVersion: string;
    }
  | { readonly kind: "generated"; readonly by: string; readonly inputs: ReadonlyArray<string> }; // e.g. V8 compile cache from server chunks

type TransformKind =
  | "copy"
  | "relocate"
  | "strip-sourcemap"
  | "brand-overwrite"
  | "codesign"
  | "jsign"
  | "patchelf-runpath"
  | "electron-fuses"
  | "electron-rename"
  | "plist-rewrite"
  | "asar-pack"
  | "sea-inject"
  | "remove";

interface LedgerRecord {
  readonly path: string; // POSIX, relative to the ledger root
  readonly owners: ReadonlyArray<ComponentRef>; // must be non-empty; >1 only for a chunk with several modules
  readonly source: Source;
  readonly sha256: string; // digest after the last transform
  readonly transforms: ReadonlyArray<{
    readonly kind: TransformKind;
    readonly before: string;
    readonly after: string;
    readonly by: string;
  }>;
}

interface Ledger {
  readonly schema: 1;
  readonly root: string;
  readonly part: PartId | "assembly";
  readonly policyDigest: string;
  readonly records: ReadonlyArray<LedgerRecord>;
  readonly mounts: ReadonlyArray<{
    readonly at: string;
    readonly ledger: string;
    readonly ledgerSha256: string;
  }>;
  readonly removed: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly treeSha256: string; // Merkle digest of (path, sha256) over the ledger root at write time
}
```

**Storage (Q1).** A ledger is written _next to_ its root, as `<root>.provenance.json`. Examples: `apps/web/dist.provenance.json`, the archive's `.provenance.json`, `release/<app>.provenance.json`. Ledgers never ship. When an assembler mounts a producer tree, it records `{at, ledger, ledgerSha256}`. A copy is an identity transform, so a mounted subtree matches by path and digest without per-file records.

**Matching at the final gate:**

1. Enumerate the final tree's members: a directory walk, the archive stream, `@electron/asar` listing and reads for ASAR, or the recorded SEA map.
2. Every member must match exactly one record, by its path under a mount and its final `sha256`. Otherwise it fails with `unclaimed-file`, `digest-mismatch` or `conflicting-owner`. A digest mismatch is what happens when an already-claimed file is replaced without a transform record.
3. Every required part and its required members (§1.10) must be present. Otherwise it fails with `missing-part` or `missing-member`.
4. Each owner then goes through `decide(owner, part)` (§1.7). LGPL (§1.8) and notice (§1.9) checks run on the same records.

**Transform contracts** limit what each transform may change, so signing and similar steps can't launder files:

| Transform                      | Allowed change                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `codesign`                     | Only Mach-O files, which the gate detects by magic number, change bytes. Only `_CodeSignature/**` and `embedded.provisionprofile` may be added. |
| `jsign`                        | Only PE files change.                                                                                                                           |
| `patchelf-runpath`             | Only the named ELF file changes.                                                                                                                |
| `electron-fuses`               | Only the Electron executable or framework binary changes.                                                                                       |
| `electron-rename`              | Path changes only; the digest is identical.                                                                                                     |
| `plist-rewrite`                | Only `Info.plist` files change.                                                                                                                 |
| `strip-sourcemap` and `remove` | Delete files only. Removing a required member still fails, because requirements are checked separately.                                         |
| `brand-overwrite`              | The new bytes must come from a recorded first-party branding source.                                                                            |

**Rejected outright:**

- a record with no owners;
- the same path claimed by two ledgers with different owners or digests;
- a symlink in a final tree or stage that resolves outside its root;
- a Rolldown or Metro virtual module id, such as one starting with `\0` or containing no path, that isn't in the pinned map from virtual id to owning package. That map covers `vite/preload-helper`, `\0commonjsHelpers.js`, `__prelude__` and similar, and is pinned from real builds.

### 1.5 Producers and their source of truth

| Producer                                                                                                                                             | Source of truth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Ledger                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rolldown/Vite builds: web main **and** worker pipelines, server `pack` (dist), SEA `bundle` pack, SEA bootstrap pack, the seven desktop pack entries | `generateBundle` output: `chunk.moduleIds` (dynamic chunks included), `asset.originalFileNames` (covering `new URL()` assets and CSS-referenced fonts), queried module ids (`?url`, `?inline`, inline WASM via `?init`) mapped to their owners. Worker outputs reach the main bundle as assets with empty `originalFileNames`, and are claimed through the worker pipeline's ledger. `publicDir` files are recorded with source `file`.                                                                                              | `licenseInventoryPlugin(part)` is added to every pack or build config through one helper. C4 checks each resolved config and each `worker.plugins`. |
| Branding writes (`apps/web/vite.config.ts:569`)                                                                                                      | Recorded through `provenance.write(path, bytes, {owner: first-party, source: file})` as a `brand-overwrite`. Alternatively the writes become emitted assets.                                                                                                                                                                                                                                                                                                                                                                         | Web ledger                                                                                                                                          |
| Runtime-asset registry (`getServerRuntimeAssets()`)                                                                                                  | Each entry's `sourcePath`, bound through `policy.declaredFiles` to a declared component                                                                                                                                                                                                                                                                                                                                                                                                                                              | Server and SEA ledgers                                                                                                                              |
| Stage installs (CLI archive, desktop, Windows sidecar)                                                                                               | The stage's pnpm graph, `pnpm list --prod --json --depth Infinity` plus lockfile integrities, **captured before cleanup** (`build-cli-archive.ts:218` deletes `pnpm-lock.yaml`, `.pnpm`, `.modules.yaml` and `.bin`). The cleanup itself (foreign `node-pty` prebuilds, nested `.bin`) is recorded as `remove`. Each retained file lies inside exactly one reported package root, with no unreported `node_modules/` segment between them.                                                                                           | Assembly ledger                                                                                                                                     |
| Cargo helpers (`native/resource-monitor`, `kde-snap-shot`, `hyprland-snap-shot`)                                                                     | `cargo metadata --locked --format-version 1 --filter-platform <triple>`, restricted to normal, non-proc-macro dependencies, which are the crates linked into the binary. Build, dev and proc-macro crates are build-time-only by classification. The built binary's digest is recorded.                                                                                                                                                                                                                                              | `<binary>.provenance.json`, written by `papilot/scripts/licenses/cargo-ledger.ts` right after `cargo build`                                         |
| C and Swift helpers (`native/browser-secret/main.c`, `native/apple-speech/*.swift`)                                                                  | First-party sources. The binary's dynamic dependencies, read with `otool -L` or `ldd` at gate time, must all be system libraries on a pinned list, so nothing non-system is bundled.                                                                                                                                                                                                                                                                                                                                                 | Helper ledger                                                                                                                                       |
| Electron runtime                                                                                                                                     | The Electron dist zip that electron-builder uses (`electron-v<version>-<platform>-<arch>.zip`), verified against Electron's `SHASUMS256.txt`. Each packaged runtime file matches a zip entry by digest, or a recorded `electron-rename`, `plist-rewrite`, `electron-fuses` or `codesign` transform. Locale pruning (`electronLanguages`) is recorded as `remove`. `libffmpeg` owner: `declared:libffmpeg@<zip version>`.                                                                                                             | Desktop assembly ledger                                                                                                                             |
| Node runtime in the SEA                                                                                                                              | `node-runtime@<engines.node>`. `apps/server/vite.config.ts:58` already enforces the host version, and cross targets pin `nodeVersion`.                                                                                                                                                                                                                                                                                                                                                                                               | SEA ledger                                                                                                                                          |
| libatomic (`bundleLinuxLibatomic`, `build-cli-archive.ts:280–320`)                                                                                   | `Source.system` with the **actual** `dpkg-query` package, version, source package and source version. The emitted `libatomic.so.1.LICENSE` must equal the header rendered from those recorded values plus the pinned `libatomic.LICENSE` text.                                                                                                                                                                                                                                                                                       | Assembly ledger                                                                                                                                     |
| Metro (`apps/mobile/metro.config.js`)                                                                                                                | The guard in `resolver.resolveRequest` (fail-fast on resolution) **and** in `serializer.processModuleFilter` (every serialized module, including the prelude and polyfills that bypass resolution). Both use one guard instance (§1.6).                                                                                                                                                                                                                                                                                              | In-build; receipt in §1.11                                                                                                                          |
| Mobile WebView producer (`apps/mobile/scripts/generate-device-stream.mts`)                                                                           | Vite runs with `configFile: false` and `write: false`, producing a minified IIFE that is written as a string to `.generated/<stem>/index.js`. `licenseInventoryPlugin("mobile-webview")` is added to that `build()` call and writes `.generated/<stem>/index.js.provenance.json`. When Metro meets a module under a declared generated root, it requires a sidecar whose digest matches the file, and runs `decide()` on every owner the sidecar lists. A module without one fails with `no-provenance`.                             | Sidecar                                                                                                                                             |
| Gradle (Android)                                                                                                                                     | The app's resolved `releaseRuntimeClasspath` (`debugRuntimeClasspath` for dev clients), with licenses from each artifact's POM. Candidate implementation: the `app.cash.licensee` Gradle plugin, which fails the build on licenses that aren't allowed. Its configuration is generated from `policy.ts`. A spike must confirm its AGP compatibility. This covers OkHttp (`t3-preview-tunnel/android/build.gradle:20`), Firebase, AndroidX, and anything a config plugin adds, because it audits the _resolved_ graph after prebuild. | `build/reports/licensee/<variant>/artifacts.json`, which feeds native notices                                                                       |
| CocoaPods (iOS)                                                                                                                                      | `Podfile.lock` (resolved pods and versions, for every target including extensions added by config plugins), plus `Pods/Target Support Files/Pods-<target>/Pods-<target>-acknowledgements.plist`, whose `Type` is classified by `decide()` and whose text feeds notices. SPM packages from `Package.resolved` need declared entries.                                                                                                                                                                                                  | Xcode phase output                                                                                                                                  |
| Vendored native inputs (first-party modules)                                                                                                         | A deliberately conservative superset: every file under each first-party native module root (`ios/`, `android/`, `cpp/`, `Vendor/`, and paths referenced by podspec `source_files` or `vendored_frameworks`, via `pod ipc spec`). Examples: `t3-highlights` compiles `Vendor/**/*.{c,h,inc}` (`T3HighlightsNative.podspec:15`), and `t3-terminal` vendors `ghostty-vt.xcframework`. The vendored-license and binary rules from §1.6 apply. A superset can only add failures.                                                          | Mobile ledger                                                                                                                                       |
| Mobile lockfile closure                                                                                                                              | Papilot's own traversal of the frozen `pnpm-lock.yaml`, starting from `importers['apps/mobile']`. It follows `dependencies`, `optionalDependencies` (all of them, conservatively), and workspace and `file:` edges into their importers. Every node in the closure must have a verdict, and licenses come from `pnpm licenses list --json --prod --filter ./apps/mobile`. The pnpm report is a data source, not the definition of the closure.                                                                                       | Mobile ledger                                                                                                                                       |

### 1.6 Ownership

- **npm owner.** The deepest pnpm-reported package root containing the file's realpath. Reported roots come from the graph of the producer's importer or stage, so external virtual stores outside the repo work. If any path segment `node_modules/<name>` between that root and the file is not itself a reported root, the file is `unowned`. That kills the manifest-less nested package (R9.4), which nearest-`package.json` attribution would hand to the parent.
- **First-party owner.** A workspace package root from `pnpm-workspace.yaml`, **or** the real root of a `file:` or `link:` dependency recorded in the lockfile. Example: `apps/mobile/modules/t3-highlights`, which the workspace globs don't match.
- **Generated roots.** `policy.generatedRoots` lists them, for example `apps/mobile/.generated/**`. Any module under a directory named `.generated`, `dist`, `build`, `out` or `lib` inside a first-party root must sit under a declared generated root **and** carry a provenance sidecar. Otherwise it fails.
- **Vendored-license rule.** A first-party directory that contains `LICENSE*`, `COPYING*` or `NOTICE*` (other than its package's own) must be the `noticeFile` directory of a declared component.
- **Binary rule.** Files ending in `.wasm`, `.node`, `.so*`, `.dylib`, `.dll`, `.exe`, `.a`, `.jar`, `.aar` or `.xcframework/**` are handled as follows:
  - inside an npm package root: the package must have a `nativePackages` entry (§1.7);
  - elsewhere: the exact path must be in `policy.declaredFiles`.
- **Copied third-party code in first-party sources (Q8).** First-party _source_ modules that a producer actually includes are scanned for `@license`, `@preserve`, `SPDX-License-Identifier:` and `Copyright` lines that don't belong to the project. A match must be a declared component. This is defence in depth; its only possible effect is to add failures.

### 1.7 Policy

`classify()` and `decide()` keep revision 1's semantics:

- strict SPDX 2.3 parsing, against SPDX list v3.28.0, with exceptions validated;
- deny by default;
- `OR` is permissive if any branch is, and `AND` only if every branch is;
- exact allowlist matching;
- build-time-only packages fail everywhere except in the mobile lockfile closure.

The revision changes four things:

```ts
interface AllowlistEntry {
  readonly component: `npm:${string}` | `declared:${string}`;
  readonly license: string; // exact SPDX expression
  readonly parts: ReadonlyArray<PartId>;
  readonly version:
    | { readonly exact: string } // heic-to 1.5.2, lamejs 1.2.7
    | {
        readonly dpkg: {
          readonly package: "libatomic1";
          readonly sourcePackagePattern: "^gcc-[0-9]+$";
        };
      } // libatomic: version recorded, not pinned
    | { readonly electronDist: true }; // libffmpeg: equals the verified Electron dist version and the stage electron devDependency
  readonly reason: string;
}

interface NativePackageDeclaration {
  // npm packages shipping binaries; the npm license field describes the JS wrapper only
  readonly name: string;
  readonly version: string; // exact; an upgrade forces review
  readonly binaries: ReadonlyArray<string>; // package-relative globs that must cover every binary in the package
  readonly embedded: string; // SPDX expression of what the binary embeds; passed through decide()
  readonly noticeFile?: string; // when the embedded notices aren't in the package
}
```

- **Parts.** heic-to is allowlisted for `web-client` only. lamejs is allowlisted for `server-runtime-deps` and `windows-sidecar`. **No LGPL entry names a mobile part**, so on mobile the contract is absence.
- **R4.7, explicit.** `mupdf` must be absent from the lockfile closure of every importer and from every ledger. This is checked separately from the AGPL classification.

### 1.8 LGPL contract

**Acquisition.** The pnpm store holds content-addressed files, not original tarballs, so tarball SRI can't be re-checked from it. `pin-lgpl.ts` (maintainer-run, offline once the cache is populated):

1. Fetches the original `.tgz` from the lockfile's `resolution.tarball`, or the registry URL for `name@version`, into `~/.cache/papilot/lgpl-tarballs/`.
2. **Verifies its sha512 against the lockfile SRI before extracting it.**
3. Extracts it into a fresh, empty directory.

**Pins**, in `papilot/scripts/licenses/pins.json`:

```ts
interface LgplPin {
  readonly component: `npm:${string}`;
  readonly version: string;
  readonly integrity: string; // lockfile SRI; checked against the root and every stage lockfile or captured graph
  readonly shipped:
    | { readonly kind: "package"; readonly files: Readonly<Record<string, string>> } // every file of the package as shipped; lamejs includes dist/lamejs.js AND dist/lamejs.iife.js (main), LICENSE, package.json, …
    | { readonly kind: "asset"; readonly from: string; readonly sha256: string }; // heic-to: dist/csp/heic-to.js -> one emitted asset
  readonly noticeText: { readonly sha256: string; readonly bytes: number }; // the exact emitted value, after the main generator's .trim() (main third-party-licenses.ts:868)
  readonly sourceUrl: string; // exact string, not a pattern
}
```

- **Exact `sourceUrl` values.**
  - lamejs: `https://github.com/shijinyu/lamejs/tree/1fb0ef5fa177413107e2e107d054a9b994e3f79c/src/js`, the encoder source from R8.
  - heic-to: `https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz`, whose tarball contains `src/`.

  A pattern match would re-admit R8's tarball that has no source.

- **Notice text (Q3, decided).** The text is: a header, then the tarball `LICENSE`, then the pinned SPDX LGPL-3.0-only text, then the pinned GPL-3.0-only text. It is generated into `papilot/licenses/notices/<name>@<version>.txt`.
  - The pin is the value the **generator actually emits**. The pin test runs the real upstream generator and hashes `entry.noticeText`.
  - The test also recomputes the notice from the SRI-verified tarball and compares it.
- **Package contract.** For each shipped package, the file set must equal `files`, with each digest matching. Executable variants (`.js`, `.mjs`, `.cjs`, `.wasm`) can't hide, because every file is pinned.
- **No bundled owners.** An LGPL component must own no module inside any chunk, Metro bundle or WebView sidecar.
- **Every notice representation** in a target is checked:
  - each `third-party-licenses.json`, including nested ones (web dist, `client/`, server, desktop): exactly **one** entry per `name@version`, with `noticeText` matching the pin and the exact `sourceUrl`;
  - any adjacent `.LICENSE` asset;
  - the package's own `LICENSE`, which is pinned through `files`.

  A duplicate entry fails.

- **Kept runtime tests.** These prove that the verbatim files actually load:
  - the HEIC worker loads its separate asset offline in Chromium and through Electron's protocol;
  - the server loads lamejs from disk, with the 32 synthesis tests.

### 1.9 Notices

- **Upstream generation stays.** It uses the production closure, `moduleIdsFromBundle` and `customNotices`.
- **I2 per target.** Every component in the target's ledgers needs an entry in that target's notice manifest(s), and a superset is allowed. This now applies to `node-runtime`, `electron-runtime` (Electron `LICENSE` and `LICENSES.chromium.html`), the crates in the Cargo helpers, and `declared:libatomic` with its recorded version.
  - The Node runtime has no `customNotices` entry today, so the CLI archive and SEA will fail I2 until one exists (Q7).
- **Mobile (R8.5c, live).** Notices must list the shipped mobile components, _including native ones_. Filtering lightningcss out of the npm superset isn't enough.
  - The in-build native checks emit a native notice manifest: Android from the Licensee report, as an app asset; iOS from the acknowledgements plist, as a bundle resource.
  - The existing licenses screen (`apps/mobile/src/features/settings/SettingsOpenSourceLicensesRouteScreen.tsx`) shows both lists (Q3).
  - The npm list still excludes build-time-only packages.
- **Engine LICENSE order** keeps its two-line assertion.

### 1.10 Fail-closed rules and per-part requirements

| Condition                                                                                                                                     | Result                           |
| --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| A required part has no ledger, or its ledger's `treeSha256` doesn't match its root at mount time (a stale ledger).                            | `missing-part` or `stale-ledger` |
| A member is unclaimed, has a digest mismatch, conflicting owners, an escaping symlink, or an unknown virtual id.                              | Fail (§1.4)                      |
| A captured stage graph or lockfile closure is empty, unparsable, or from a pnpm version different from `packageManager`.                      | Fail                             |
| A node in the lockfile closure has no license verdict. This is tested by omitting a single _transitive_ entry while keeping every direct one. | `coverage`                       |
| The autolinking resolver, Gradle task or pod audit exits non-zero, returns nothing, or lacks its sentinel.                                    | Fail; no fallback                |
| **Required members, per part.** These replace "every part has an npm component".                                                              | Fail if any is missing           |

The required members are:

| Part                         | Required members                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------- |
| web-client                   | `index.html`, `third-party-licenses.json`, `assets/heic-to-1.5.2.js`              |
| server-bundle                | the `bin` entry chunk, `third-party-licenses.json`                                |
| runtime-assets               | `pdfium.wasm`, `synctex.wasm`, and their `.LICENSE` files                         |
| server-runtime-deps          | `@breezystack/lamejs`, `node-pty`, the fff platform package                       |
| cli-native (linux)           | `lib/libatomic.so.1` and its `.LICENSE`, with recorded dpkg values                |
| electron-runtime             | `libffmpeg` at its platform path; Electron `LICENSE` and `LICENSES.chromium.html` |
| node-runtime                 | a notice entry                                                                    |
| resource-monitor             | the binary and its crate notices                                                  |
| mobile-native-ios / -android | at least one resolved artifact, and the `expo-modules-core` pod or Maven module   |

### 1.11 Test strategy

**(a) Unit checks.** These are fast, run on fixtures, and each fixture plants **exactly one fault**. Every check has a named mutation that it must kill.

| Check                         | Single-fault fixtures                                                                                                                                                                                                                                                                | Mutation to kill                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Policy (`classify`, `decide`) | Malformed SPDX (`GPL-3.0-only OR`, `MIT) AND GPL-3.0-only`); invalid `WITH`; MPL/EPL/CDDL/EUPL; unknown ids; a version mismatch; the wrong part; a 5th allowlist entry; a `nativePackages` entry missing for a `.node`; a declared embedded LGPL.                                    | `mpl-permissive`, `ignore-parts`, `ignore-version`, `binary-inherits-wrapper`       |
| Ledger matching               | An unclaimed member; **an already-claimed file replaced**; **a whole part omitted** (the server tree without `client/`); conflicting owners; an empty owner list; an escaping symlink; an unknown virtual id; a stale ledger; a `codesign` transform that changes a non-Mach-O file. | `skip-unclaimed`, `trust-path-only`, `missing-part-as-empty`, `unchecked-transform` |
| Rolldown producer             | Separate fixtures for a dynamic chunk, a worker-only import, `new URL()`, inline WASM, a CSS font, and a public copy, each from an MPL package.                                                                                                                                      | `main-plugins-only`, `ignore-originalFileNames`, `skip-publicDir`                   |
| Ownership                     | A manifest-less nested package; an external virtual store (must pass); a `file:` module root; a generated module without a sidecar.                                                                                                                                                  | `nearest-package-json`, `workspace-globs-only`                                      |
| Stage capture                 | Cleanup before capture; a target-specific removal that isn't recorded.                                                                                                                                                                                                               | `capture-after-cleanup`                                                             |
| Lockfile closure              | One transitive entry omitted while all directs stay; a stale build-time-only entry.                                                                                                                                                                                                  | `direct-deps-only`                                                                  |
| LGPL                          | heic stubbed; the notice shortened by one line; the notice emptied; a duplicate manifest entry; `lamejs.iife.js` modified (with `lamejs.js` intact); `sourceUrl` set to the tarball (lamejs); the asset bundled into a chunk; a tarball whose SRI doesn't match.                     | `truncated-notice`, `pin-one-variant`, `pattern-sourceUrl`                          |
| Metro guard                   | **The same guard instance called twice after catching the first rejection** (the cache must not hold the rejected owner); a success cached for one policy digest must not apply under another.                                                                                       | `memoize-before-verdict`, `cache-across-policy`                                     |
| Autolinking (dev audit)       | Mocked `win32`: spawn receives `[process.execPath, <autolinking JS entry>, …]`.                                                                                                                                                                                                      | `spawn-cmd-shim`                                                                    |

**(b) Release-entry fault matrix.** This proves release enforcement. It lives in the `papilot-license-enforcement.yml` workflow, path-filtered to the license, build and mobile config code. For each target, one patch from `papilot/scripts/licenses/faults/` is applied to a scratch worktree, and the **real release entry** is run: the web build, `runServerBuild`, `build-exe`, `build-cli-archive`, the desktop artifact build, and for mobile `expo export:embed` (what the embedded profiles' Gradle and Xcode bundling runs), the Gradle task, and the Xcode phase script. Each run must fail with its named reason code. One fault per run, so one surviving check can't hide another check's removal.

| Target                            | Faults (each in its own run)                                                                                                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| web                               | MPL in main; MPL worker-only; MPL `new URL` asset; GPL `.wasm` in `public/`; a post-ledger overwrite; heic stubbed; heic notice truncated; heic bundled                                                                                                                              |
| server tree / SEA                 | web dist missing; an extra `.mjs` in `cliAssetDir` that isn't in the map (must **pass**, because it isn't embedded); an embedded asset without a binding; the bootstrap imports MPL                                                                                                  |
| CLI archive                       | an unclaimed file in `resource-monitor/`; MIT parent with an MPL child (local `file:` tarball); `lamejs.iife.js` modified; libatomic header version wrong                                                                                                                            |
| desktop                           | an undeclared binary in `extraResources`; an `afterPack` write that isn't recorded; `libffmpeg` from a different Electron zip; `server-runtime-deps` missing; a claimed ASAR file replaced                                                                                           |
| mobile embedded (`preview`)       | MPL import in app JS; MPL import via the WebView producer; **heic-to import (absence)**; **lamejs import (absence)**, both in app JS and in the WebView producer; an MPL transitive dependency with directs intact; a stale embedded bundle present before build (see receipt below) |
| mobile dev client (`development`) | a GPL POM Gradle dependency; a GPL pod; an undeclared `LICENSE` directory under a first-party module's `Vendor/`; a config-plugin-added Gradle dependency with an unknown license                                                                                                    |

**Bundle reuse.** Wrapping `customSerializer` would risk recursion through Expo's `unwrapOriginalSerializer`, so tying evidence to bundle bytes isn't available. The design **forces rebundling** instead:

- the post-install hook fails if any embedded bundle output already exists in the working copy;
- the config plugin sets the Gradle bundle task's `outputs.upToDateWhen { false }`;
- the Xcode bundle phase has no declared outputs, so it always runs;
- the guard writes a receipt `{buildId, policyDigest, modulesChecked}`, and the post-bundle step requires a receipt for this build ID with the current policy digest and `modulesChecked > 0`.

**(c) Kept tests.** The HEIC offline replacement test, the lamejs server-loading and synthesis tests, the raster alpha assertion, and the existing engine regression tests, renamed by behaviour.

There is no suite-time quota. The fault matrix is slow by nature and runs only when its paths change.

## 2. Findings map

**Legend:**

- **Held:** fixed in an earlier round; its regression test stays.
- **Moot:** the code is deleted.
- **P:** a process item.
- **Live:** still open; the design element named in the row addresses it.

Rows that changed in revision 2 are marked **(r2)**.

| Finding                                            | Disposition                                                                                                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1.1 `cross-spawn`                                 | Held.                                                                                                                                                           |
| R1.2 LICENSE order; SyncTeX/zlib notice            | Held. The `runtime-assets` required members and the LICENSE assertion (§1.9, §1.10) enforce it.                                                                 |
| R1.3 The probe can't fail                          | §3.4.                                                                                                                                                           |
| R1.4 No AGPL check                                 | `decide()`, plus the explicit MuPDF absence check (§1.7) **(r2)**.                                                                                              |
| R1.5 Upstream call sites import the probe          | Held (generic worker registry).                                                                                                                                 |
| R1.6 Report accuracy                               | Held **(r2)**: keep the `positions.ts` note (0.15's review flow) and the note that the render worker is excluded; §3.4 reports wall and worker time separately. |
| R1.7 fmt/lint exclusions                           | Held.                                                                                                                                                           |
| R2, R3                                             | Held; P.                                                                                                                                                        |
| R4.1–4.4                                           | Held.                                                                                                                                                           |
| R4.5 CI copyleft guard                             | All of §1.                                                                                                                                                      |
| R4.6                                               | P.                                                                                                                                                              |
| R4.7 `pnpm why mupdf` empty                        | **Live (r2):** an explicit check of the lockfile closure and ledgers for `mupdf` (§1.7), plus the probe's artifact-rooted assets (§3.4).                        |
| R5.1–R5.4, R5.8–R5.10                              | Held. E1 metamorphic tests extend R5.10.                                                                                                                        |
| R5.5a Guard walks manifests only                   | Producers and targets (§1.3, §1.5).                                                                                                                             |
| R5.5b Unresolved optional dependencies             | Captured stage graph and lockfile closure (§1.5).                                                                                                               |
| R5.5c Declared expressions trusted                 | Strict SPDX, plus `nativePackages`: binaries no longer inherit the wrapper's license **(r2)**.                                                                  |
| R5.5d Build-script files, natives, WASM            | Final-tree ledger matching, the binary rule, and the Cargo, C and Swift helper producers **(r2)**.                                                              |
| R5.5e–h                                            | §1.7; declared components; the `pdfium.wasm` notice is held.                                                                                                    |
| R5.6 heic readable and replaceable; source links   | §1.8.                                                                                                                                                           |
| R5.7 Gutter constant                               | §3.1.                                                                                                                                                           |
| R6 Exactly four entries                            | Policy test.                                                                                                                                                    |
| R7.1 Builds never run the audit                    | **(r2)** Final-tree gates per target, and the release-entry fault matrix.                                                                                       |
| R7.2 CMap cost and budget                          | Targeted parsing is held; **the budget part reopens (r2)** in §3.3.                                                                                             |
| R7.3, R7.4, R7.8                                   | Held.                                                                                                                                                           |
| R7.5 Worker uses the minified HEIC                 | Worker producer; no bundled owners; asset pin.                                                                                                                  |
| R7.6 Classifier too permissive; MPL report         | §1.7. The MPL report is produced per target from the ledgers.                                                                                                   |
| R7.7 Tables split                                  | §3.1.                                                                                                                                                           |
| R8.1a–e                                            | Stage graph and ownership roots; required members; ledger matching; exact versions; fault matrix.                                                               |
| R8.2a                                              | Held.                                                                                                                                                           |
| R8.2b                                              | §3.2.                                                                                                                                                           |
| R8.3 Budget, loop, deadline, fuzz                  | Fixes held; **budget reopens (r2)**, §3.3.                                                                                                                      |
| R8.4                                               | Held.                                                                                                                                                           |
| R8.5a Expo bypass                                  | §1.3 mobile targets.                                                                                                                                            |
| R8.5b lightningcss build-time                      | `buildTimeOnly`, verified by the Metro guard and the native producers.                                                                                          |
| R8.5c Notices only what ships                      | **Live (r2):** mobile notices must cover the shipped JS and native components (§1.9).                                                                           |
| R8.5d Branding subpath                             | Fixed on main (`df8364cf65`).                                                                                                                                   |
| R8.6 lamejs source pinned to a commit              | Exact `sourceUrl` pin (§1.8).                                                                                                                                   |
| R8.7 Multi-word tables                             | §3.1, worked example A.                                                                                                                                         |
| R9.1a EAS no audit                                 | In-build native checks, the post-install hook, and the fault matrix **(r2)**.                                                                                   |
| R9.1b Direct dependencies only                     | Gradle and CocoaPods resolved graphs; lockfile closure **(r2)**.                                                                                                |
| R9.1c Tests green after deletion                   | Fault matrix.                                                                                                                                                   |
| R9.2a pnpm path false failures                     | **Live (r2) as ownership:** pnpm-graph roots handle repo and external stores.                                                                                   |
| R9.2b Unpaired maps                                | Moot.                                                                                                                                                           |
| R9.2c Guard caches before validating               | Success-only cache, scoped per build and policy; same-instance double-call test.                                                                                |
| R9.3 TS6307                                        | Tests live in `papilot/scripts/licenses/`; `third-party-licenses.test.ts` reverts to main.                                                                      |
| R9.4a Directory without a manifest                 | Unreported `node_modules` segments are unowned (§1.6).                                                                                                          |
| R9.4b Wiring test built the plugin directly        | Fault matrix through the real entries.                                                                                                                          |
| R9.5 In-column table; three columns                | §3.1, worked example C; three-column pages stay unsplit.                                                                                                        |
| R9.6 Unresolved Kids                               | §3.2.                                                                                                                                                           |
| R9.7 Wall clock untested                           | §3.3.                                                                                                                                                           |
| R9.8 lamejs padded                                 | Package file contract.                                                                                                                                          |
| R9.9 Raster alpha                                  | Held.                                                                                                                                                           |
| R10.1 Map pairing spoofable                        | Moot.                                                                                                                                                           |
| R10.2 heic stubbed                                 | §1.8; fault matrix.                                                                                                                                             |
| R10.3 EAS profiles (`SOURCEMAP_FILE`)              | Map steps moot. **EAS-profile enforcement is live (r2):** the embedded and dev-client fault rows.                                                               |
| R10.4 Similar widths                               | §3.1, worked example B.                                                                                                                                         |
| R10.5 Kids order                                   | §3.2.                                                                                                                                                           |
| R10.6a Relative `.pnpm` paths                      | **Live (r2) as ownership** (§1.6).                                                                                                                              |
| R10.6b Windows `.cmd`                              | Unit check.                                                                                                                                                     |
| R10.7a–c Surviving mutations                       | Fault matrix; resolver-only module fixture; clock test.                                                                                                         |
| R10.8 Revert proof                                 | Single-fault matrix.                                                                                                                                            |
| R11 Direction 1–5                                  | §1.3, §1.5; the Metro guard at resolution and serialization; native checks in build plus the post-install hook.                                                 |
| R11 Line count                                     | Measured after the first complete target (§4).                                                                                                                  |
| R11 Truncated notices                              | §1.8.                                                                                                                                                           |
| R11 Short right column                             | §3.1, worked example B.                                                                                                                                         |
| R11 `/Count` mismatch                              | §3.2.                                                                                                                                                           |
| R11 `.cmd` survivor                                | Unit check.                                                                                                                                                     |
| R11 Desktop pnpm                                   | §5.                                                                                                                                                             |
| R11 Web wiring timeout                             | The test is deleted. Its job moves to the fault matrix, which has no time quota.                                                                                |
| Outstanding: EAS approves a map without its bundle | Moot, confirmed: no step consumes maps.                                                                                                                         |
| Outstanding: invalid mappings or missing sources   | Moot, confirmed.                                                                                                                                                |
| Outstanding: external pnpm virtual store           | **Live (r2) as ownership** (§1.6); fixture must pass.                                                                                                           |
| Outstanding: map-digest mutation                   | Moot.                                                                                                                                                           |
| D1 Gates miss final artifacts                      | §1.3 targets and §1.4 matching; part-omission and claimed-file-replacement tests.                                                                               |
| D2 Mobile producers outside inventories            | WebView producer, Gradle, CocoaPods, vendored inputs (§1.5); Q4 from revision 1 moves into this phase.                                                          |
| D3 Wrong owner with equal file lists               | Provenance with digests through overwrites; real package roots; `nativePackages`; `file:` roots; virtual-id map.                                                |
| D4 LGPL input and output contract                  | §1.8.                                                                                                                                                           |
| D5 Silent stage and lockfile gaps                  | Capture before cleanup; closure traversal; per-part requirements; dpkg record; Electron dist identity.                                                          |
| D6 Release enforcement                             | §1.11 (b); guard at resolution and serialization; in-build native checks; forced rebundling.                                                                    |
| D7 Page identity                                   | §3.2.                                                                                                                                                           |
| D8 Aggregate budgets                               | §3.3.                                                                                                                                                           |
| D9 Classifier underspecified                       | §3.1 worked examples, symmetric alignment, `{band, column}`.                                                                                                    |
| D10 Dispositions                                   | This table.                                                                                                                                                     |
| D11 Desktop pnpm                                   | §5.                                                                                                                                                             |
| D12 Quotas                                         | §4.                                                                                                                                                             |

## 3. Engine correctness plan

### 3.1 Reading order (E1)

**Definitions.** All measures are in points. `em` is the median font size weighted by character count.

- **Rows** cluster words by baseline: |Δbaseline| ≤ 0.3 em, with font sizes within 20%.
- **Fragments** split a row at word gaps larger than `τ = max(0.6 em, 2 × row median word gap)`. With Courier 10, spaces are 6 pt, so τ = 12. With Times 10, τ ≈ 6.6. Word gaps below τ count as occupied, which removes monospace "rivers".
- **Channels** are vertical intervals at least `gMin = 0.5 em` wide that stay free of fragments across consecutive rows. A row whose _word box_ intersects a channel _crosses_ it.
- **Band edges.** `bandL` and `bandR` are the minimum and maximum word x within the band. A **side extent** runs from the channel edge to the band edge on that side. _It is never bounded by another channel._
- **Prose side.** At least max(3, 0.3·|S|) support rows have an adjacent fragment with at least 3 words and a width of at least 0.6 × the side extent. _S_ is the set of support rows: rows with fragments on both sides of the channel.
- **Alignment (mirror-symmetric).** Either the right side's left edges or the left side's right edges must be flush: at least 70% within ±0.25 em of their mode, with the rest within 3 em (indents).
- **Accept a gutter** if and only if |S| ≥ 3, alignment holds, and both sides are prose.
- **Bands** are cut only by rows that cross an _accepted_ gutter.
- **Kind** is `two` when exactly one gutter is accepted in each column band. Pages with two or more accepted gutters in a band, or none, are `single` and stay **unsplit**. Three-column pages therefore report `twoColumns = false` until `locate`, `align` and `annotate` are verified end to end (Q6, decided).

**Worked examples.** These are the real fixtures in `pdfium-regressions.test.ts`: Courier 10 pt, a 612×792 page, rows 16 pt apart.

**A. R8 8×4 multi-word table** (`:1383`).

- Cells start at x = 72, 177, 282 and 387. Each is 15 characters, or 90 pt, except the last at 84 pt. Cell gaps are 15 pt, which is at least τ = 12.
- The intro row (Helvetica 11, from x = 72 to about 440) crosses every candidate channel, so the table band is its 8 rows. `bandL` = 72 and `bandR` = 471.
- The channels are [162, 177], [267, 282] and [372, 387], each with support 8.

| Channel    | Left side extent / fill | Right side extent / fill | Result   |
| ---------- | ----------------------- | ------------------------ | -------- |
| [162, 177] | 90 / 1.00 ✓             | 294 / 0.31 ✗             | rejected |
| [267, 282] | 195 / 0.46 ✗            | 189 / 0.48 ✗             | rejected |
| [372, 387] | 300 / 0.30 ✗            | 84 / 1.00 ✓              | rejected |

No gutter is accepted, so the page is `single`, with **9 lines**. Measuring extents to the _next channel_ would accept [267, 282]; that is exactly the trap the review named, and the band-edge definition prevents it.

**B. Short right column** (the R11 case; `:1489` with the right column at 144 pt).

- Left prose rows run 50→296 (41 characters). Left table rows run 50→158, then 173→293.
- Right lines run 313→457 (24 characters, 5 words). `bandL` = 50 and `bandR` = 457.
- The channel is [296, 313] (17 pt) with support 12. No row crosses it.
- Right side: extent 144, fill 1.00, 12 rows, 5 words ✓. Left side: extent 246; 4 prose rows at fill 1.00 (≥ max(3, 3.6)) ✓; the 8 table rows reach only 0.49, which is allowed.
- Alignment: right-side left edges are all at 313 ✓.

The gutter **[296, 313] is accepted**. The page is `two`, with **24 lines**. The old rule required each side to exceed 25% of the page width, and 144 ≤ 153, so it rejected this case.

**C. In-column table** (`:1412`; right column 313→559).

- The page gutter [296, 313] is accepted as in B, with right extent 246 and fill 1.00.
- The internal channel [158, 173] covers only rows 2–9, because rows 0, 1, 10 and 11 cross it.
  - Its left extent is 108, at fill 1.00 ✓.
  - Its right extent runs to `bandR` = 559, so it is 386, and the "Score value…" fragment reaches only 0.31 ✗. It is rejected.

The result is `two` with **24 lines**, and each table row stays joined within its column.

**D. Three columns.**

- With 26 pt gutters (columns 156 pt wide, starting at x = 36, 224 and 412), the channels [192, 224] and [380, 412] each fail on one side (fill 0.45 against the band-edge extent).
- With 16 pt gutters, the same thing happens.

Both pages are `single`, `twoColumns === false`, with **12 lines**.

**API.**

- Each line carries `columnRef: {band: number; column: 0 | 1}`.
- `page.columnBounds(ref)` returns `[bandL, gutter.x0]` or `[gutter.x1, bandR]` for that band. A single-column page returns `{band: 0, column: 0}` → `[bandL, bandR]`.
- `side(rect)` and `spanning(rect)` use the gutter of the band that contains the rect.
- The consumer call sites move from `columnBounds(column)` to `columnBounds(ref)`:
  - `align.ts:505`, `:563`
  - `inline.ts:247`, `:879`
  - `locate.ts:414`, `:738`, `:776`
  - `round.ts:630`
  - `effects.ts:1429`

**Fixtures.**

- The worked examples A–D, with explicit expected gutters asserted on `page.columnModel`.
- The F-RO-1 parametric sweep:
  - gutters ∈ {8, 10, 12, 15, 20, 30} pt;
  - left widths ∈ {144, 162, 200, 240} pt;
  - right widths ∈ {100, 144, 162, 240} pt, at least 3 words per line;
  - 3, 6, 12 or 40 rows;
  - short columns;
  - both content-stream orders.
- Spanning abstracts, `figure*` captions and `table*`.
- Negative controls: underfull lines, display math, `lineno`, description lists, and the documented `p{}` table case.
- Real pdfLaTeX output: `article` with `twocolumn`, `IEEEtran`, `acmart`.
- Metamorphic properties: translation, scale, **mirror**, which holds now that alignment is symmetric, gutter widening, and permutation of stream order.

The mutation to kill is `width-ratio-25pct`.

### 3.2 Structural inspection and page identity (E2)

- **Eager whole-tree validation** happens at `PdfDocument` open, before any metadata is returned. It checks:
  - node `/Type`;
  - that Kids are references that resolve;
  - **generation numbers:** a reference `N G R` must match the xref entry's generation, or the kid is unresolved;
  - cycles;
  - duplicate leaves;
  - that `/Count` equals the leaf count at **every** node;
  - depth ≤ 64;
  - that the leaf count equals `FPDF_GetPageCount`.
- **Identity before trust.** At open, for every index _i_:
  1. `EPDFDoc_GetPageObjectNumberByIndex(doc, i)` must equal `leaves[i].objNum`. This function is present in `@embedpdf/pdfium` 2.15.1.
  2. Only then can any page return trusted metadata.

  Boxes and rotation are still compared when each page loads, but **for geometry only** (`pdfiumRuntime.ts:183–199`). A mismatch there marks that page's geometry fail-closed; it doesn't retract identity.

- **Failure.** Any structural or identity failure makes every page fail closed, before the first trusted result can escape.

| Fixture    | Case                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-PT-1     | `/Count 2` with one leaf.                                                                                                                                                                                   |
| F-PT-2     | Count mismatch at depth 2.                                                                                                                                                                                  |
| F-PT-3     | `/Kids [3 0 R 99 0 R]` and the reverse order.                                                                                                                                                               |
| F-PT-4     | A non-reference kid.                                                                                                                                                                                        |
| F-PT-5     | A cycle.                                                                                                                                                                                                    |
| F-PT-6     | A duplicate leaf.                                                                                                                                                                                           |
| F-PT-7     | Depth 65.                                                                                                                                                                                                   |
| F-PT-8     | A wrong generation number.                                                                                                                                                                                  |
| **F-PT-9** | **Two pages with identical boxes and rotation but different `/Resources`, so the leaf order is swapped against PDFium's index.** The test asserts that the _first page accessed_ (p1) already fails closed. |
| F-PT-10    | Positive control: the 1,323-page manual returns `ok`.                                                                                                                                                       |

The mutation to kill is `skip-count-compare`. A second mutation, `identity-after-first-trusted`, must also be killed.

### 3.3 Budgets, memory and deadlines (E3)

**Today.**

- Budgets are per document. `objStmCache`, `cmapCache` and `pageCache` are unbounded Maps (`pdfInspect.ts:986–988`).
- Dictionary token parsing (`:308`) runs without ticks.
- A failed or partial decode is charged only partly (`:795–810`).

```ts
interface InspectJob {
  readonly signal: AbortSignal; // the compare job's cancellable deadline
  readonly maxWorkSteps: number; // aggregate actual work across all pages and the tree
  readonly maxDecodedBytes: number; // aggregate decoded bytes
  readonly maxCacheBytes: number; // LRU cap across all caches
  readonly now: () => number;
}
interface PageBudget {
  readonly logicalSteps: number;
  readonly logicalBytes: number;
} // per page, independent of the cache
```

- **Two counters.**
  - _Logical_ per-page cost decides each page's outcome. A cache hit charges the cached cost again, so cold and warm order give the same result.
  - The _actual_ job-level work bounds the aggregate CPU and decoding. Once it is exhausted, or the signal aborts, the remaining pages fail closed. Budgets can only move results towards fail-closed.
- **Memory.** One LRU with a byte cap covers object streams, CMaps and page metadata. Eviction changes only time.
- **No context-dependent caching.** Failures caused by a budget or the deadline are never cached; only structural failures are.
- **All work is charged.**
  - The tokenizer ticks every 256 bytes it scans.
  - Every decode stage is charged for its input bytes before it runs, and for its output, including failed stages.
  - Synchronous `inflateSync` runs with `maxOutputLength` ≤ the remaining job bytes, so the byte budget bounds its time.
  - The clock and the signal are checked at every tick, at the existing cadence of the first tick and then every 16th.

**Tests (injected clock and signal):**

1. **Aggregate exhaustion:** with a small job budget, the later pages fail closed and the earlier results are unchanged.
2. **Cold vs warm order:** pages 0..n and n..0 give identical results when the aggregate isn't exhausted.
3. **Cancellation** mid-page.
4. **No cached budget failures:** a page that failed on budget succeeds when retried with a fresh budget.
5. **Cache cap:** eviction under the byte cap doesn't change results.
6. **Clock:** the clock advances past the deadline after the first successful check. This kills `clock-first-tick-only`.
7. **Fuzz** termination.

### 3.4 Probe (E4)

- **Result type:** `PdfProbeResult = {ok: true, report} | {ok: false, failures, report?}`.
- **Golden fixture:** `papilot/packages/engine/probe-fixture/` holds the PDF, its `.synctex.gz` and `probe.expected.json`.
- **Removed:** `skipSynctex` and the `min*` defaults.
- **Loaded bytes are hashed.** In SEA mode both WASM loaders read through `NodeSea.getRawAsset` (`pdfiumRuntime.ts:43`, `synctex.ts:155`). Every loader therefore reports the sha256 of the _exact bytes_ it passes to WebAssembly. The probe compares those digests with the target ledger's records for `pdfium.wasm` and `synctex.wasm`.
- **Artifact-rooted paths.** In non-SEA modes, resolved paths must also lie inside `--artifact-root`.
- **The parent converts every failure into `ok: false`.** `spawnPdfProbe.ts:65` turns each of these into a failure instead of rejecting:
  - timeout (`error.killed` or a signal);
  - a crash (non-zero exit or a signal);
  - stdout that isn't valid JSON or doesn't match the schema;
  - empty output.
- **Timing:** wall time and worker time are reported separately.
- **Four modes:** source, packed CLI extracted outside the checkout, SEA, and Electron. All four reports must be equal, apart from paths and timings.

## 4. Deletions and measurement (no quotas)

**Deleted:**

- the forensic block in `scripts/lib/third-party-licenses.ts`: `:1583–1714` and `:1809–4178`, which covers source-map pairing, Hermes and debug-ID handling, filesystem walkers, notice regexes, code sniffers, build-script grepping, the fallback autolinking walk and the early-return guard;
- `apps/mobile/scripts/audit-mobile-export.mts`;
- the map steps in `.github/actions/eas-local-build/action.yml`;
- the `eas.json` `SOURCEMAP_FILE` change;
- `scripts/build-license-wiring.test.ts`;
- the branch's growth of `scripts/lib/third-party-licenses.test.ts`.

**Moved:**

- The SPDX classifier (`:1197–1474`) moves to `papilot/scripts/licenses/policy.ts`.
- The pins and the allowlist move to `papilot/scripts/licenses/`.
- The notice inputs move to `papilot/licenses/`.

**Target state:**

- `scripts/lib/third-party-licenses.ts` returns to main byte for byte.
- Papilot's code lives in `papilot/scripts/licenses/`: policy, ownership, the provenance ledger, the producer plugins, stage capture, the Cargo ledger, the gate, LGPL, the mobile guard and native checks, the WebView producer hook, and the pin tool.
- Seams appear in the upstream build entry points and configs that §1.3 names: the web, server and seven desktop pack configs, `cli.ts`, `build-cli-archive.ts`, `build-desktop-artifact.ts` (`afterSign` and stage capture), `metro.config.js`, `app.config.ts` (the config plugin), `generate-device-stream.mts`, and `apps/mobile/package.json`. All are ledgered in `papilot/UPSTREAM_PATCHES.md`.

**Measurement.** Production and test line counts, and seam sizes, are measured and reported _after the web target works end to end_, and again after each later target. They are not acceptance criteria.

**Engine.** One classifier in `render/columns.ts` replaces `pdf.ts:358–638`. `ensurePageTree` gains identity and generation checks. `pdfInspect.ts` gains the job budget and the LRU. The regression tests are reorganized by behaviour, with no assertion dropped.

## 5. Desktop staged-install failure

**Status: pre-existing on main, reproduction unverified.**

- **Blocked again.** `pgrep -x pnpm` returned PID 39872 during this revision: `pnpm install --frozen-lockfile --offline …`, in disk wait, not started by this task.
- **The mechanism is on main.** It was traced statically in revision 1 and confirmed again here:
  - the root `packageManager` is copied into the stage manifest (branch `:4245`, main `:4145`);
  - no lockfile is copied into the stage;
  - the stage runs `vp install --prod`;
  - pnpm 12's env installer raises `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` for `packageManagerDependencies` whenever frozen mode reaches a stage with no lockfile.
- **Tracked separately.** This is its own packaging issue, not part of the license work.
- **Branch acceptance requires a clean desktop build:** the macOS arm64 staged production install through `afterSign` with the gate passing.
- **Repro, once pnpm is idle (frozen and offline):** a minimal stage containing `packageManager` and no lockfile, running `pnpm install --prod --offline --frozen-lockfile`, on both trees. The full path is `pnpm_config_frozen_lockfile=true node scripts/build-desktop-artifact.ts --platform mac --arch arm64 --keep-stage`.
- **Fix (Q5, revised).** Derive a **frozen stage lockfile from the reviewed root resolution**, instead of using `--no-frozen-lockfile`. The same mechanism covers the CLI archive stage, which has the same pattern (`build-cli-archive.ts:182`). The stage install then runs with `--frozen-lockfile --offline`, and pnpm itself rejects any inconsistent projection.

## 6. Open questions

These are only the questions that change the design. Items the review decided are not repeated: the resolver plus serialization guard, the post-install placement, the full GPL and LGPL texts, and unsplit three-column pages.

| #   | Question                                                                                                                                                                                                                                | Recommendation                                                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | Where do ledgers live? Sibling files next to their root, or inside the trees?                                                                                                                                                           | **Sibling files `<root>.provenance.json`, never shipped.** Mounts reference them by digest. In-tree ledgers would ship build metadata and complicate ASAR and SEA. CI jobs that split producers and assemblers upload the sibling ledgers alongside their trees.                                                                                          |
| Q2  | `nativePackages`: exact-version declarations for every npm package that ships a binary (`node-pty`, the fff platform packages, `@transcribe-cpp/*`, `@cursor/sdk-*`, `@embedpdf/pdfium`'s WASM, …). Is the maintenance cost acceptable? | **Yes.** It is the only non-forensic way to satisfy R5.5c. An upgrade forces a review of what the binary embeds.                                                                                                                                                                                                                                          |
| Q3  | Mobile native notices: ship them as a native resource, and show them in the existing licenses screen (this is mobile UI work; `apps/mobile-nitro` too if it ships, see Q6)?                                                             | **Yes.** R8.5c requires native components in the shipped notices.                                                                                                                                                                                                                                                                                         |
| Q4  | Installer wrappers (the NSIS stub, the AppImage runtime pinned at 1.0.3, the deb control files, DMG): are they inside the desktop gate?                                                                                                 | **Declare them as components of an `installer` part with notices.** After the installers are built, verify that each installer contains exactly the gated app tree plus its declared wrapper. Phase 2 covers DMG and zip; NSIS and AppImage follow.                                                                                                       |
| Q5  | How should the frozen stage lockfile be derived?                                                                                                                                                                                        | **Spike (a): a committed stage importer**, `papilot/desktop-stage/package.json`, generated from `selectCliRuntimeExternalDependencies` and the desktop runtime dependencies and kept in sync by a test, deployed with `pnpm deploy --prod`. **Fallback (b):** a projection of the root lockfile subgraph into the stage. Both install frozen and offline. |
| Q6  | Is `apps/mobile-nitro` a shipped Papilot target?                                                                                                                                                                                        | **Confirm.** If it ships, it is a mobile target with its own producers. Its Modules, Gradle and Pods get the same native checks, and its JS bundler gets the guard. If it doesn't ship, exclude it explicitly in the target table.                                                                                                                        |
| Q7  | The Node runtime inside the SEA and CLI archive has no notice today. This gap is pre-existing upstream.                                                                                                                                 | **Add `declared:node-runtime`** with Node's `LICENSE` for `engines.node`, pinned through the same acquisition and pin flow as LGPL. It becomes a required member, so I2 fails until it exists.                                                                                                                                                            |
| Q8  | Copied third-party source in first-party directories: run the marker scan, or accept the risk?                                                                                                                                          | **Run the marker scan on producer-included first-party sources.** It can only add failures. The residual risk without markers stays documented.                                                                                                                                                                                                           |

## 7. Phase 2 acceptance criteria

1. **Final-tree gates pass on clean real builds:** web, server tree, SEA, the CLI archive (linux x64 and mac arm64), **a clean desktop build (macOS arm64)**, the Windows sidecar where CI has Windows, mobile `preview` (embedded) and `development` (dev client).
2. **The release-entry fault matrix (§1.11 b)** fails every fault with its named reason, one fault per run.
3. **Unit checks** kill every named mutation, and the replay table is included.
4. **Engine:** the worked examples A–D, F-RO, F-PT (including F-PT-9) and the E3 tests are green; the 292 existing tests stay green; compare/render median stays at about 205 ms or better (measured, not a gate).
5. **Line counts and seam sizes** are reported after the first complete target.

## Appendix A: Spikes and verified facts

None of this is committed. The spike files are in the session scratchpad.

**From revision 1:**

- **Vite/Rolldown:** `chunk.moduleIds` and `asset.originalFileNames` exist; worker pipelines are separate; small assets are inlined as data URIs.
- **pnpm 12:** the mobile `pnpm licenses list` spike returned 681 packages; build-time-only packages are `lightningcss` and `lightningcss-darwin-arm64`; `node-forge` is `(BSD-3-Clause OR GPL-2.0)`; three first-party `file:` modules report `Unknown`.
- **pnpm environment forwarding:** settings reach scripts as `pnpm_config_*`.
- **Expo/Metro hook points:** as documented in revision 1.

**Verified for revision 2, at `5cb00cd755`:**

- **Server build order.** `runServerBuild` copies `apps/web/dist` to `dist/client` and applies icon overrides _after_ the pack's `writeBundle` gate. With no web dist it only logs a warning (`cli.ts:98–118`).
- **SEA.** `runServerBuildExe` runs pack `"bundle"`, then the gate, then pack `"1"`, which builds the bootstrap and embeds `cliAssets(cliAssetDir)`; that function keeps only `.mjs`, `.wasm` and `.LICENSE` (`cli.ts:160–166`, `apps/server/vite.config.ts:150–165`, `cli-assets.ts:6`).
- **CLI archive.** The stage cleanup deletes the lockfile, manifest and pnpm metadata (`build-cli-archive.ts:218–233`). libatomic records its dpkg values (`:280–320`). Members are staged separately: executable, `client/`, `resource-monitor/` (`:646–650`). The gate runs before signing (`:657`).
- **Desktop.** `afterPack` is `prepare-server-compile-cache.cjs`, or `linux-after-pack.ts` on linux. `extraResources` covers `cursor-sdk`, `resource-monitor`, the linux capture, gnome and browser-secret helpers, mac `apple-speech`, the Windows server sidecar and WSL runtime. `asarUnpack` rules vary per platform (`build-desktop-artifact.ts:1093–1133`, `:2873–2916`). There are seven pack entries in `apps/desktop/vite.config.ts`. The native helpers are Cargo (three, all with `Cargo.lock`), C (`browser-secret`) and Swift (`apple-speech`).
- **Web branding.** `closeBundle` overwrites `manifest.webmanifest` and the icons in the outDir (`apps/web/vite.config.ts:569–579`).
- **Mobile.**
  - The `generate-device-stream.mts` `build()` call uses `configFile: false`, `write: false` and the `iife` format, and writes into `.generated/<stem>`.
  - `t3-preview-tunnel` declares `com.squareup.okhttp3:okhttp:4.12.0`, and `t3-agent-notifications` declares Firebase and AndroidX.
  - `T3HighlightsNative.podspec` compiles `Vendor/**/*.{c,h,inc}`, and `T3TerminalNative.podspec` vendors `ghostty-vt.xcframework`.
  - EAS profiles: `development`, `development-simulator` and `preview:dev` are dev clients; `preview`, `production` and `testflight` embed a bundle.
- **LGPL packages.** `@breezystack/lamejs@1.2.7` ships `dist/lamejs.js` (`module`/`import`) and `dist/lamejs.iife.js` (`main`/`require`). The main generator calls `.trim()` on `noticeFile` content (main `third-party-licenses.ts:868`). heic-to's `dist/csp/heic-to.js` is 2,995,463 bytes.
- **PDFium.** `@embedpdf/pdfium@2.15.1` exports `EPDFDoc_GetPageObjectNumberByIndex`. The inspector caches are unbounded Maps (`pdfInspect.ts:986–988`).
- **Probe.** `spawnPdfProbe` uses `execFile` with a 30 s timeout (`:65`). Both WASM loaders use `NodeSea.getRawAsset` in SEA mode.
- **Notices.** No `customNotices` entry exists for the Node runtime.
