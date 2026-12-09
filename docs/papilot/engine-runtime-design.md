# Engine runtime: design and plan (phase 1, revision 3)

This is a design document only; no fixes are implemented. Line references are to `5cb00cd755` unless they say `main` (origin/main at `aff49c9054`) or name a package version.

Revision 3 narrows the design to a first slice, **Phase A**, as the review of `ecceb78222` asked. It also folds in the maintainer's license-policy decision, taken after the Electron finding (§3.4). The review closed four items, and they stay as revision 2 wrote them:

- the LGPL contract (D4);
- page identity (D7);
- the findings dispositions (D10);
- dropping line and suite-time quotas (D12).

Everything outside Phase A is condensed into §6 with its known requirements, so nothing is lost.

**License policy** (maintainer decision, replacing the 4-entry allowlist):

- **Strong copyleft is denied:** GPL, AGPL, SSPL and similar. A strong-copyleft license with a runtime or linking exception is allowed only through an explicit declaration that names the exception. libatomic's `GPL-3.0-or-later WITH GCC-exception-3.1` is the known case.
- **Weak copyleft is allowed with compliance:** LGPL-2.0, LGPL-2.1, LGPL-3.0, MPL-2.0, and EPL-2.0 if it comes up.
  - The obligations are an exact notice, and a source pointer at the exact version.
  - LGPL modules that we distribute as JS packages (heic-to, lamejs) must also stay verbatim, un-bundled and replaceable: the D4 contract.
- **The Electron runtime is one declared component**, pinned by Electron version and platform archive digest.
  - It ships Electron's `LICENSE` and `LICENSES.chromium.html` unmodified, with a source pointer to the matching Electron and Chromium release.
  - libffmpeg folds into it.
  - Policy needs no per-component Chromium audit. It does need proof that no strong-copyleft component without an exception is compiled into the darwin-arm64 archive (§3).
- **Unknown licenses fail** (deny by default).
- **MuPDF** stays out, and the PDF backend stays behind the engine's PDF adapter.
- **Build-time-only tools** pass by classification.
- **The engine LICENSE** keeps "Copyright (c) 2026 Cui Chen" above "Copyright (c) 2026 Papilot contributors".

`docs/papilot/development.md` is brought in line with this policy during implementation, not in this revision.

## 0. Summary

1. **Phase A** is web and server, as they ship inside the desktop app, plus macOS arm64 desktop. It consists of:
   - one member verifier, with directory, ASAR, ZIP and DMG readers;
   - small producer adapters;
   - one mandatory publish check immediately before publication, which consumes the exact verified DMG and ZIP digests.
2. **Every other target is release-blocked.** The publish check rejects SEA, the standalone CLI and its npm launcher, Windows, Linux, macOS x64, mobile native builds, mobile OTA updates, and the hosted web deploy, which Vercel builds from source. These features stay in the product until they're gated; the maintainer decides release timing.
3. **The desktop gate is unconditional.** app-builder-lib 26.16.1 emits `afterSign` only when signing happened, so nothing relies on it. The packaging driver verifies the finished `.app`, the DMG and the ZIP after electron-builder exits, on both the signed and the unsigned path.
4. **Transforms can't launder bytes.**
   - Every transform verifies its input digests before it runs.
   - Signing is accepted only after `codesign --verify --strict`, a check of the expected Team ID, and a Mach-O-aware proof that only the signature changed.
   - Fuses may change only the fuse wire bytes.
   - Branding sources must be reviewed first-party files, identified by real location; a `file:` or `link:` dependency never qualifies.
   - Notarization and stapling move into the sign hook, so they are recorded at their actual position.
5. **Ledgers travel with build outputs across release jobs.** The vite-manifest copy and restore, and the branding overwrite, are recorded transforms.
6. **`decide()` is class-based** (§2.8). Every license expression is classified as permissive, weak-copyleft, strong-copyleft-with-exception, strong-copyleft or unknown.
   - Weak copyleft passes only when its compliance record is present.
   - An exception passes only with a declaration that names it.
   - Strong copyleft and unknown fail.
   - The old allowlist becomes a small declared-components file for things that have no npm metadata. It is not a copyleft exemption list.
7. **Milestone 1** delivers three things for the exact darwin-arm64 archive, documented in this doc:
   - the Electron runtime's declared-component record;
   - evidence that no strong-copyleft component without an exception is compiled in;
   - licenses for Mantle and ReactiveObjC.
8. **Engine.**
   - A third-column rule, with the 240/150/45 pt fixture and its mirror.
   - A job-level monotonic deadline, checked in the parser and inflate loops.
   - The parent cancels a job by terminating its worker.
   - Xref and page-tree allocations at open are charged to the budget.
   - A real cancellation test.
9. **pnpm.** One identical frozen, offline command is recorded for both trees, and §5 contains an issue draft. Branch acceptance requires a verified macOS result from the gate.

## 1. Phase A scope

### 1.1 Targets

| Target               | Final tree                                                                                                                          | Required parts                                               | Gate                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| web-client (nested)  | `apps/web/dist` after every Vite hook, including the branding plugin's `closeBundle` overwrites (`apps/web/vite.config.ts:569`)     | `web-client`                                                 | A Vite `closeBundle` hook with `{order: "post", sequential: true}`, registered last |
| server-tree (nested) | `apps/server/dist` after `runServerBuild` has copied `client/` and applied the icon overrides (`apps/server/scripts/cli.ts:98–118`) | `server-bundle`, `runtime-assets`, `web-client` at `client/` | End of `runServerBuild`; a missing web dist fails                                   |
| desktop-mac-arm64    | The `.app` under `stageDistDir/mac-arm64/`, and the members of the DMG and the ZIP                                                  | §1.3                                                         | The driver, after electron-builder exits (§2.4)                                     |

Nested targets are verified where they are built, for fast feedback, and again as members of the desktop app. Only the desktop gate is authoritative.

### 1.2 Publication set and the publish check

Phase A may publish exactly these files:

- the arm64 DMG and ZIP (`<artifactNamePrefix>-<version>-arm64.dmg` and `.zip`);
- their two `.blockmap` files;
- the arm64 entries of `latest-mac.yml`, on non-preview channels.

`papilot/scripts/licenses/publish-check.ts` is the last step before every publication step. Its inputs are the exact list of files that step will publish, and the verification records uploaded by gated jobs. It applies these rules:

1. **Every file needs a record.** The file must be named in a verification record, and its sha256, recomputed at this point, must equal the recorded value. The ZIP is also re-verified member by member against the record's `.app` member list. The release job runs on Linux, which can read ZIP but not DMG, so the DMG is checked by digest only.
2. **Blockmaps** must be byte-identical to the blockmaps recorded in the same verified run.
3. **`latest-mac.yml`**, after the merge step, may name only verified artifacts: every `files[]` entry, and the top-level `path` and `sha512`, must match a verified artifact's sha512 and size.
4. **The record itself must qualify:**
   - its `policyDigest` equals the policy at the release commit;
   - its `target` is in the gated set;
   - its `signing.mode` is `developer-id`, with `notarized` and `stapled` both true.

   Unsigned builds are verified but never published.

5. **Anything else is rejected** with `ungated-target` and the file name.

**Placement.**

- **`release` job:** the check runs after "Resolve release asset list" (release.yml:925) and before "Publish release" and "Publish first release" (`:990`, `:1007`). The inherited asset list includes CLI archives, `SHA256SUMS`, Linux, Windows and x64 artifacts, and an optional APK, so every release fails until the workflow is scoped to gated targets (Q3).
- **Every other publication step** runs the same check with no gated target, so each one is rejected:
  - `update_feed`;
  - `publish_cli` (the npm launcher fetches CLI archives);
  - `publish_aur`;
  - `build_web` and `deploy_web`: Vercel builds from source after `vp install --lockfile-only` re-resolves the lockfile (`:1240`, `:1268`), so no local final tree exists to gate;
  - the Android APK mirror step;
  - the mobile EAS build, submit and update workflows.

### 1.3 Desktop parts (macOS arm64)

| Part                     | Location in the `.app`                                                                                                                                                                                                                                                                                                                | Producer                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desktop-shell`          | `app.asar` → `apps/desktop/dist-electron/**`                                                                                                                                                                                                                                                                                          | The seven Rolldown pack entries (`apps/desktop/vite.config.ts:90–194`)                                                                                      |
| `server-tree`            | `app.asar` → `apps/server/dist/**`, plus the unpacked fonts and `.glb` files under `app.asar.unpacked/`                                                                                                                                                                                                                               | Nested target                                                                                                                                               |
| `server-runtime-deps`    | `app.asar` → `node_modules/**`, and `app.asar.unpacked/node_modules/**`                                                                                                                                                                                                                                                               | The desktop stage's pnpm graph, captured before any cleanup                                                                                                 |
| `cursor-sdk-platform`    | `Resources/node_modules/@cursor/**`                                                                                                                                                                                                                                                                                                   | Relocated stage packages (`build-desktop-artifact.ts:1461`)                                                                                                 |
| `electron-runtime`       | Everything that comes from the Electron dist zip, after renames, the plist rewrite and locale pruning. This includes `libffmpeg.dylib`, the helper apps, the Squirrel, Mantle and ReactiveObjC frameworks, and `Resources/LICENSE.electron.txt` and `Resources/LICENSES.chromium.html`, which electron-builder moves into the bundle. | The verified Electron zip, as one declared component (§2.8)                                                                                                 |
| `resource-monitor`       | `Resources/resource-monitor/**`                                                                                                                                                                                                                                                                                                       | Cargo ledger                                                                                                                                                |
| `apple-speech`           | The Swift helper under `Resources/`                                                                                                                                                                                                                                                                                                   | First-party source. Its dynamic dependencies must be on a pinned list of system libraries.                                                                  |
| `compile-cache`          | What `generatePreparedServerCache` writes under `Resources/`                                                                                                                                                                                                                                                                          | The afterPack hook. The output is generated; its inputs are the verified server chunks and the packaged Electron binary.                                    |
| `app-metadata`           | `Info.plist` files, `icon.icns`, `PkgInfo`, `app-update.yml`                                                                                                                                                                                                                                                                          | electron-builder transforms, from first-party configuration                                                                                                 |
| `signature`              | `**/_CodeSignature/CodeResources`, `Contents/CodeResources` (the staple), `embedded.provisionprofile`                                                                                                                                                                                                                                 | The sign hook, or the ad hoc fuse reset on the unsigned path                                                                                                |
| `dmg-wrapper` (DMG only) | `.background/*`, `.DS_Store`, `.VolumeIcon.icns`, and `Applications → /Applications`                                                                                                                                                                                                                                                  | A first-party background, rendered by `sips` from the staged SVG (`build-desktop-artifact.ts:2611`), placed by electron-builder's DMG layout (`:2987–3006`) |

**Required members**:

| Part                | Required members                                                                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| web-client          | `index.html`, `third-party-licenses.json`, `assets/heic-to-1.5.2.js`                                                                                                                                            |
| server-bundle       | the `bin` entry chunk, `third-party-licenses.json`                                                                                                                                                              |
| runtime-assets      | `pdfium.wasm`, `synctex.wasm`, and their `.LICENSE` files                                                                                                                                                       |
| server-runtime-deps | `@breezystack/lamejs`, `node-pty`, the darwin-arm64 fff package                                                                                                                                                 |
| electron-runtime    | `Resources/LICENSE.electron.txt` and `Resources/LICENSES.chromium.html`, byte-identical to the archive's `LICENSE` and `LICENSES.chromium.html`; Mantle and ReactiveObjC entries in the desktop notice manifest |
| compile-cache       | The hook reports `ran` (not `skipped`) on release builds                                                                                                                                                        |
| resource-monitor    | the binary and its crate notices                                                                                                                                                                                |

## 2. Verifier, ledgers and transforms

### 2.1 Members and readers

```ts
type Member =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly sha256: string;
      readonly size: number;
      readonly executable: boolean;
    }
  | { readonly kind: "symlink"; readonly path: string; readonly target: string }
  | { readonly kind: "dir"; readonly path: string };

interface MemberReader {
  list(root: string): AsyncIterable<Member>;
}
```

- **dir.** An `lstat` walk that never follows symlinks.
- **asar.** Reads the `@electron/asar` header and reads each file by its offset.
  - Entries flagged `unpacked` must exist under `app.asar.unpacked/` and are read from there.
  - **Integrity:** the `ElectronAsarIntegrity` hash in `Contents/Info.plist` must equal the sha256 of the ASAR header. That ties the ASAR to the signed plist.
- **zip.** Reads the central directory, with the Unix mode taken from the external attributes (symlinks and the executable bit), and computes each digest while streaming. Entries with `..`, absolute paths, duplicates or encryption are rejected.
- **dmg** (macOS only). Mounts the image with `hdiutil attach -readonly -nobrowse -noautoopen -mountpoint <fresh temp dir>`, keeping hdiutil's checksum verification on. It then runs the dir reader and detaches with `hdiutil detach` in a `finally`.

**Symlinks** must resolve inside their root. The one exception is the declared `Applications → /Applications` member of the DMG.

**App identity.** `appTreeSha256` is a Merkle digest over the sorted members, covering path, kind, `sha256` or symlink target, and the executable bit. The DMG and the ZIP must each contain exactly one `.app` whose members equal the verified `.app`, plus the declared wrapper in the DMG.

### 2.2 Ledgers

The ledger model is revision 2's §1.4, restricted to the Phase A parts:

```ts
type PartId =
  | "web-client"
  | "server-bundle"
  | "runtime-assets"
  | "server-runtime-deps"
  | "cursor-sdk-platform"
  | "desktop-shell"
  | "electron-runtime"
  | "resource-monitor"
  | "apple-speech"
  | "compile-cache"
  | "app-metadata"
  | "signature"
  | "dmg-wrapper";

interface LedgerRecord {
  readonly path: string;
  readonly owners: ReadonlyArray<ComponentRef>; // non-empty
  readonly source: Source; // module-graph | file | package-file | dist-archive | generated
  readonly sha256: string; // after the last transform
  readonly transforms: ReadonlyArray<TransformRecord>;
}
```

- **Storage.** Ledgers sit next to their root as `<root>.provenance.json` and never ship. Mounts reference a ledger by its digest.
- **Matching.**
  - Every member matches exactly one record, by path and final digest.
  - Every required part and required member is present.
  - Every owner passes `decide()` (§2.8).
- **Reason codes:** `unclaimed-file`, `digest-mismatch`, `conflicting-owner`, `missing-part`, `missing-member`, `stale-ledger`.

### 2.3 Transforms

**Rule.** Before a transform runs, it recomputes the digests of its inputs and compares them with the ledger, or with the previous transform's recorded outputs. Afterwards it records its outputs.

Some transforms run inside electron-builder, where they can't be instrumented. Those are bracketed: the hook before them records the inputs, and the check after them enforces the output contract.

| Transform                                                                                                                        | Runs in                                                                                                                            | Input check before                                                                                                                                                                                                                            | Output contract after                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`: the vite-manifest copy and restore                                                                                  | `build_bundle`, then the desktop job                                                                                               | The ledger is written after the copy is staged                                                                                                                                                                                                | After "Restore web asset manifest", the tree equals the ledger: `client/.vite/manifest.json` is present with its recorded digest, and `vite-manifest.release.json` is gone                                                                                                                                                                                                                                                                                                                                                                                |
| `brand-overwrite`                                                                                                                | `applyWebBrandAssets` (`build-desktop-artifact.ts:4100`), and release-desktop.yml's "Apply web client branding" step (`:324–330`)  | The target's current digest equals the ledger. The source's realpath lies inside `policy.brandingRoots`: repo-relative, first-party, under no pnpm-reported package root and no `file:` or `link:` root, with no symlink hop out of the root. | The new bytes equal the source bytes. Records `{source, before, after}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `stage-assembly`                                                                                                                 | The driver                                                                                                                         | Producer ledgers are verified when mounted                                                                                                                                                                                                    | Writes the stage ledger. The stage gate runs before electron-builder starts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| electron-builder pack: ASAR pack, Electron copy, renames, plist rewrite, locale pruning, the license-file move, `extraResources` | electron-builder                                                                                                                   | The stage gate                                                                                                                                                                                                                                | Verified in the afterPack hook                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `compile-cache`                                                                                                                  | The afterPack hook                                                                                                                 | The pre-hook tree equals the stage ledgers plus the Electron zip, with electron-builder's recorded transforms. The hook executes the packaged binary, so this check runs first.                                                               | Outputs only under the declared cache directory, recorded as generated. The hook takes the **afterPack snapshot** last; nothing writes between the snapshot and the fuse step.                                                                                                                                                                                                                                                                                                                                                                            |
| `electron-fuses`                                                                                                                 | app-builder-lib `doAddElectronFuses`                                                                                               | The afterPack snapshot                                                                                                                                                                                                                        | Only `Electron Framework` changes, and the changed bytes lie inside the fuse wire. The wire is the `dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX` sentinel, then a version byte (unchanged), a length byte, and `length` fuse bytes, with one sentinel per slice. Every new byte is `0`, `1` or `r`, and a fuse already in state `r` (removed) stays unchanged. On the unsigned path, the ad hoc re-signature (`resetAdHocDarwinSignature`, which runs `codesign --sign - --force` on the `.app`) may also change signature regions, under the Mach-O contract below. |
| `codesign`                                                                                                                       | The sign hook `scripts/sign-macos.ts`, which electron-builder calls only on the signed path                                        | The tree equals the afterPack snapshot plus the fuse delta                                                                                                                                                                                    | Non-Mach-O bytes are unchanged, and every Mach-O passes the signature-only proof. The only additions allowed are `_CodeSignature/CodeResources` at bundle roots, and an `embedded.provisionprofile` equal to the declared profile. Then `codesign --verify --deep --strict --verbose=2` must pass, and the identity must match: the leaf `TeamIdentifier` equals `policy.release.teamId`, with the chain Developer ID Application → Developer ID Certification Authority → Apple Root CA.                                                                 |
| `notarize` and `staple`                                                                                                          | The sign hook, after the codesign checks. `mac.notarize` is set to `false`, so electron-builder's `notarizeIfProvided` is skipped. | The tree equals the post-sign record                                                                                                                                                                                                          | `xcrun stapler validate` passes, and `spctl --assess --type execute` reports a notarized Developer ID. The staple adds only `Contents/CodeResources`. The submission ID is recorded.                                                                                                                                                                                                                                                                                                                                                                      |
| `dmg` and `zip`                                                                                                                  | electron-builder targets                                                                                                           | n/a                                                                                                                                                                                                                                           | The driver gate: the members equal the verified `.app`, plus the wrapper for the DMG                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

**Signature-only proof**, applied to each Mach-O file and each fat slice:

- The slice count and the CPU types are equal.
- The bytes before the code-signature offset are equal, masking only:
  - the fat header's slice sizes;
  - `ncmds` and `sizeofcmds`, when an `LC_CODE_SIGNATURE` command was added;
  - the `LC_CODE_SIGNATURE` command itself;
  - the `__LINKEDIT` segment's `filesize` and `vmsize`.
- If the file already had a signature before signing (arm64 binaries are always at least linker-signed), its signature offset is unchanged.
- **Cross-check (tests only):** running `codesign --remove-signature` on copies of the file before and after signing gives equal digests.

**Unsigned path.** The driver sets `CSC_IDENTITY_AUTO_DISCOVERY=false` (`build-desktop-artifact.ts:4333`), so `sign()` finds no identity and returns false. Neither the sign hook nor `afterSign` runs, and the driver checks the fuse and ad hoc contracts itself after electron-builder exits.

### 2.4 The unconditional desktop gate

1. **Producers** (web, server and the desktop packs) write their ledgers, and the nested gates run.
2. **Transport across jobs** (§2.5) is verified at restore.
3. **The branding overwrite** is recorded.
4. **Stage assembly.** The stage's pnpm graph is captured before any cleanup, and the stage gate runs.
5. **electron-builder**, run as a CLI subprocess (`build-desktop-artifact.ts:4383`), does the following in order:
   1. packs the app;
   2. runs the afterPack hook, which verifies the tree, writes the compile cache, and takes the snapshot;
   3. flips the fuses;
   4. on the signed path, runs the sign hook. The hook verifies its input, runs osx-sign, checks the signature, the identity and the signature-only proof, then notarizes, staples and records the result.
   5. builds the DMG and the ZIP.
6. **The driver gate** runs after the subprocess exits and before `copyDesktopBuildArtifacts` (`:4418`), on **both** paths:
   1. The `.app` members are matched against the ledgers and transform records. The fuse and signature contracts are re-checked from the afterPack snapshot, so a signed build with no sign-hook record fails.
   2. The signing mode is either `developer-id` or `adhoc`. For `developer-id`, the sign hook's record must exist, and the driver re-runs `codesign --verify --strict` and the identity check.
   3. The DMG and ZIP members equal the `.app`, plus the wrapper in the DMG.
   4. The driver writes `desktop-mac-arm64.verification.json`, containing:
      - `target`, `commit` and `policyDigest`;
      - `appTreeSha256` and the member list;
      - `signing`: `{mode, teamId, notarized, stapled}`;
      - `electron`: `{version, zipSha256, evidenceDigest}`;
      - the ledger digests;
      - `artifacts`: `{name, sha256, sha512, size}` for the DMG, the ZIP and both blockmaps.
7. **Upload and publish.** The record is uploaded with the artifacts, and the release job's publish check (§1.2) consumes it.

The existing `validateMacPackagedPayload` (`:4415`) stays. It checks the payload's shape and isn't a license check.

### 2.5 Ledgers across release jobs

- **`build_bundle`** (release.yml:605–623). After "Stage web asset manifest", it writes `apps/server/dist.provenance.json`, with the web ledger mounted at `client/`, and `apps/desktop/dist-electron.provenance.json`. Both are added to the `js-bundle` upload paths. The artifact root is `apps/`, so they restore in place.
- **release-desktop.yml** (`:278–291`). After "Restore web asset manifest", `verify-tree` checks both trees against their ledgers before anything else reads them. The relocated manifest is a `transport` record.
- **Branding.** release-desktop.yml's branding step (`:324–330`, run only for CLI archives today) and the driver's `applyWebBrandAssets` both record a `brand-overwrite`.
- **Desktop to release job.** The desktop job uploads the verification record together with the DMG and ZIP, and `release` downloads `desktop-*` into `release-assets/`. The record is a `.json` file, so the publication globs (`*.dmg`, `*.zip`, `*.yml`, `*.blockmap`) don't include it, and the publish check also asserts that it isn't published.

### 2.6 Producers in Phase A

| Producer                                                                                          | Source of truth                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rolldown/Vite: web main and worker pipelines, the server pack, and the seven desktop pack entries | From `generateBundle`: `chunk.moduleIds`, `asset.originalFileNames`, and queried module ids (`?url`, `?inline`, `?init`); `publicDir` files are recorded as `file`. A single `licenseInventoryPlugin(part)` helper is added to every config, including `worker.plugins`. |
| Runtime assets                                                                                    | Each registry entry's `sourcePath`, bound to a declared component                                                                                                                                                                                                        |
| Desktop stage pnpm graph                                                                          | `pnpm list --prod --json --depth Infinity` plus the lockfile integrities, captured before cleanup. The stage lockfile is traversed from the stage importer, including optional and workspace edges.                                                                      |
| Cargo (`resource-monitor`)                                                                        | `cargo metadata --locked --format-version 1 --filter-platform aarch64-apple-darwin`, restricted to normal, non-proc-macro dependencies                                                                                                                                   |
| Swift (`apple-speech`)                                                                            | First-party source. `otool -L` must list only libraries on the pinned system list.                                                                                                                                                                                       |
| Electron dist zip                                                                                 | The zip digest, verified against Electron's `SHASUMS256.txt`. Each runtime member matches a zip entry by digest, or a recorded transform. The whole archive is one declared component, and the milestone 1 evidence is bound to its digest.                              |
| Compile cache                                                                                     | Generated by the afterPack hook (§2.3)                                                                                                                                                                                                                                   |
| DMG background                                                                                    | Rendered with `sips` from the staged first-party SVG; generated                                                                                                                                                                                                          |

### 2.7 Ownership

Revision 2's §1.6 rules apply unchanged, restricted to the Phase A parts:

- **npm owner:** the deepest pnpm-reported package root. A file under an unreported `node_modules` segment is unowned.
- **First-party owner:** a workspace root, or the real root of a `file:` or `link:` dependency in the lockfile. That counts for ownership only, never as a branding source.
- **Binaries:** a binary inside an npm package needs a declared-components entry for that exact package version, stating the license of what the binary embeds (§2.8). The npm license field describes only the JS wrapper.
- **Marker scan:** first-party sources that a producer includes are scanned for third-party license markers.
- **MuPDF:** `mupdf` must be absent from the stage lockfile and from every ledger.

### 2.8 Policy

```ts
type LicenseClass =
  | "permissive"
  | "weak-copyleft"
  | "strong-copyleft-with-exception"
  | "strong-copyleft"
  | "unknown";

interface ComplianceRecord {
  // papilot/licenses/compliance/<id>@<version>.json, reviewed and committed
  readonly component: `npm:${string}` | `declared:${string}`;
  readonly version: string; // exact
  readonly license: string; // the weak-copyleft expression this record covers
  readonly notice: { readonly sha256: string; readonly bytes: number }; // the exact emitted notice text
  readonly source: {
    readonly kind: "npm-tarball" | "git-commit" | "release";
    readonly url: string; // exact string, never a pattern
    readonly commit?: string; // 40-hex; required for git-commit and release
  };
  readonly form?: "verbatim-package" | "verbatim-asset"; // required for LGPL JS we distribute (D4)
}

type DeclaredComponent =
  // papilot/licenses/declared-components.json: things without npm metadata
  | {
      readonly kind: "single";
      readonly id: string; // e.g. "libatomic", "mantle", "reactiveobjc", "npm:node-pty#binary"
      readonly version: string;
      readonly license: string; // SPDX, classified like any other expression
      readonly exception?: string; // must name the exact SPDX exception in `license`, e.g. "GCC-exception-3.1"
      readonly binding: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
    }
  | {
      readonly kind: "aggregate"; // the Electron runtime
      readonly id: "electron-runtime";
      readonly version: string; // "44.10.1"
      readonly platform: string; // "darwin-arm64"
      readonly archiveSha256: string; // verified against Electron's SHASUMS256.txt
      readonly notices: ReadonlyArray<{ readonly path: string; readonly sha256: string }>; // LICENSE and LICENSES.chromium.html, unmodified
      readonly highestClass: "permissive" | "weak-copyleft";
      readonly evidence: string; // path of the milestone 1 evidence file, bound to archiveSha256
    };
```

**Classification.** Expressions are parsed strictly, as SPDX 2.3, against SPDX license list v3.28.0. Exceptions must be valid SPDX exception ids. Identifiers are classified from explicit lists in `policy.ts`; any identifier not on a list is `unknown`.

| Class                          | Identifiers                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| permissive                     | MIT, MIT-0, BSD-2-Clause, BSD-3-Clause, ISC, Apache-2.0, Zlib, 0BSD, BSL-1.0, CC0-1.0, Unlicense, BlueOak-1.0.0, Python-2.0, X11, and others on the reviewed list. A `WITH` exception on a permissive license (e.g. `Apache-2.0 WITH LLVM-exception`) stays permissive, because such exceptions only add permissions. |
| weak-copyleft                  | LGPL-2.0-only/-or-later, LGPL-2.1-only/-or-later, LGPL-3.0-only/-or-later, MPL-2.0, MPL-2.0-no-copyleft-exception, EPL-2.0                                                                                                                                                                                            |
| strong-copyleft                | GPL-1.0/2.0/3.0 (-only and -or-later), AGPL-1.0/3.0 (-only and -or-later), SSPL-1.0, EUPL-1.1/1.2, OSL-3.0, RPL-1.1/1.5, Sleepycat                                                                                                                                                                                    |
| strong-copyleft-with-exception | `<strong-copyleft> WITH <exception>`                                                                                                                                                                                                                                                                                  |
| unknown                        | Everything else: `LicenseRef-*`, missing or unparsable expressions, and identifiers not on a list (for example MPL-1.1, OFL-1.1, CDDL, EPL-1.0, CC-BY-SA; see Q1)                                                                                                                                                     |

**`decide(component, expression)`:**

1. **Leaves.**
   - A permissive leaf passes.
   - A weak-copyleft leaf passes only if a compliance record exists for that exact component, version and license, and that record passes the checks in §2.9.
   - A strong-copyleft-with-exception leaf passes only if a declared component for that exact component and version names the same exception id.
   - strong-copyleft and unknown leaves fail, with reason `strong-copyleft` or `unknown`.
2. **`OR`** passes if any branch passes. The verdict records the branch taken: the least restrictive branch that passes, so `MIT OR GPL-3.0-only` resolves to MIT and needs no record.
3. **`AND`** passes only if every operand passes. Its class is that of its most restrictive operand.
4. **The aggregate Electron runtime** passes only if all of these hold:
   - `highestClass` is permissive or weak-copyleft;
   - its evidence file exists and names the same `archiveSha256`;
   - every `notices` file in the `.app` is byte-identical to the archive's;
   - a compliance record exists, with the Electron and Chromium release pointers.
5. **Build-time-only** packages fail everywhere except the lockfile closure.
6. **Verdict reasons:** `strong-copyleft`, `unknown`, `weak-without-record`, `record-mismatch`, `exception-undeclared`, `lgpl-not-verbatim`, `aggregate-evidence`, `parse-error`.

**The declared-components file** holds only things that have no npm metadata:

- in Phase A: the Electron runtime aggregate, Mantle and ReactiveObjC (bound to their framework paths inside the archive), and the binaries embedded in npm packages. That last group covers `node-pty`, the darwin-arm64 fff package, the `@transcribe-cpp` dylibs, `@cursor/sdk` for darwin-arm64, the keyring and Clerk natives, and `@embedpdf/pdfium`'s WASM.
- in later phases: libatomic, the Node runtime, and native embeds on other platforms.

Every declared component's license still goes through `decide()`; a declaration never exempts a component.

### 2.9 Weak-copyleft compliance

Every weak-copyleft component that ships needs a `ComplianceRecord`, and the record's checks run against every target where the component ships:

- **Notice.** The `notice` digest equals the exact text the notice generator emits, after its `.trim()` (main `third-party-licenses.ts:868`), in every notice representation of the target, with exactly one entry per `name@version`.
- **Source pointer.** It must be exact for the version, and its form is checked:
  - `npm-tarball`: the URL equals the canonical registry tarball URL for that exact version; the tarball's sha512 matches the lockfile SRI when acquired; and the tarball contains the source form. Minified-only tarballs need `git-commit` instead.
  - `git-commit`: a repository URL plus a 40-hex commit.
  - `release`: an upstream release tag plus the commit it pointed to when it was pinned.
- **LGPL JS that we distribute.** Any npm component under an LGPL license (today heic-to and lamejs) also needs the D4 contract from revision 2's §1.8:
  - the tarball is acquired and verified against the SRI;
  - every shipped file is pinned, including both lamejs dist variants;
  - it owns no module inside any chunk;
  - it is loaded at runtime as a separate, replaceable file;
  - the runtime loading tests stay.

  Without it, the component fails with `lgpl-not-verbatim`.

- **MPL-2.0 and EPL-2.0.** These are file-level copyleft, so their files may be bundled into chunks; the notice and the source pointer are the obligations.
- **The Electron runtime.**
  - The notices are `LICENSE.electron.txt` and `LICENSES.chromium.html`, unmodified.
  - The source pointer is the `electron/electron` tag `v44.10.1` with its commit, plus the Chromium tag that Electron pins at that commit, with its commit.

### 2.10 Notices

Every component in a target's ledgers needs an entry in that target's notice manifest(s); a superset is allowed. For the desktop target, that means:

- Electron's two unmodified files;
- Mantle and ReactiveObjC, whose license texts come from the upstream `LICENSE` at the pinned commits (§3.3);
- the `resource-monitor` crates;
- the components embedded in npm-package binaries.

### 2.11 Tests

**(a) Unit checks.** Each fixture plants exactly one fault, and each check has a named mutation it must kill.

| Check              | Single-fault fixtures                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Mutation to kill                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Classification     | Malformed SPDX (`GPL-3.0-only OR`, `MIT) AND GPL-3.0-only`); an invalid `WITH` exception; `LicenseRef-x`; an unlisted id (`OFL-1.1`); `Apache-2.0 WITH LLVM-exception` (must classify as permissive)                                                                                                                                                                                                                                                                                                                                                                                                         | `unknown-as-permissive`, `with-always-exception`                                                                   |
| `decide()`         | `GPL-3.0-only`, `AGPL-3.0-only` and `SSPL-1.0` each fail. `MPL-2.0` fails without a record and passes with one. A record for another version fails. A record whose notice digest differs from the emitted notice fails. A record whose source URL isn't version-exact (an untagged repository, `latest`) fails. `LGPL-3.0-only` with a record but no D4 pin fails. `GPL-2.0-only WITH Classpath-exception-2.0` fails undeclared, fails when the declaration names another exception, and passes when correctly declared. `MIT OR GPL-3.0-only` passes as MIT without a record. `MIT AND GPL-3.0-only` fails. | `weak-without-record`, `record-any-version`, `exception-without-declaration`, `or-first-branch`, `and-any-operand` |
| Electron aggregate | Evidence missing; evidence bound to another digest; `LICENSES.chromium.html` changed by one byte; `highestClass: "strong-copyleft"`; no compliance record                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `aggregate-skip-evidence`, `notice-by-name`                                                                        |
| Ledger             | An unclaimed member; a claimed file replaced; a whole part omitted; conflicting owners; empty owners; an escaping symlink; an unknown virtual id; a stale ledger                                                                                                                                                                                                                                                                                                                                                                                                                                             | `skip-unclaimed`, `trust-path-only`, `missing-part-as-empty`                                                       |
| Readers            | zip: an escaping symlink, a `..` entry, a duplicate entry. asar: an `unpacked` flag with no file, an integrity mismatch. dmg: an extra top-level file                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `zip-ignore-mode`, `asar-skip-unpacked`                                                                            |
| Transforms         | A fuse delta outside the wire; a fuse byte outside {`0`, `1`, `r`}; codesign changing a non-Mach-O file; Mach-O bytes changed outside the signature; an addition outside the allowed set; a branding source under a `file:` root; a branding source reached by a symlink out of `brandingRoots`; the manifest restore missing                                                                                                                                                                                                                                                                                | `unchecked-transform`, `fuse-any-byte`, `branding-any-source`                                                      |
| Publish check      | A file with no record; a digest mismatch; an unsigned record; a policy digest mismatch; a `latest-mac.yml` entry naming x64; a blockmap from another run; a CLI archive in the list                                                                                                                                                                                                                                                                                                                                                                                                                          | `publish-by-name`, `allow-adhoc`                                                                                   |

**(b) Real-entry fault runs.** Each run applies one fault patch in a scratch worktree and runs the real entry point. The desktop rows run on a macOS runner.

| Entry                                                                                                                                           | Fault                                                                                                                                                                                                                                                                             | Expected reason                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Driver, unsigned                                                                                                                                | The afterPack hook rewrites one `app.asar` member with `@electron/asar`, without recording it                                                                                                                                                                                     | `digest-mismatch`, and the ASAR integrity check also fails                            |
| Driver, signed with an ephemeral self-signed identity in a temporary keychain (the policy identity for this test is that certificate's SHA-256) | The sign hook replaces a helper app's Mach-O with a different Mach-O, then signs                                                                                                                                                                                                  | `signature-only`                                                                      |
| Driver, unsigned                                                                                                                                | A branding override whose source lies in a local `file:` dependency                                                                                                                                                                                                               | `branding-source`                                                                     |
| Driver, unsigned                                                                                                                                | An undeclared binary in `extraResources`                                                                                                                                                                                                                                          | `unclaimed-file`                                                                      |
| Driver, unsigned                                                                                                                                | `server-runtime-deps` missing                                                                                                                                                                                                                                                     | `missing-part`                                                                        |
| Driver, unsigned                                                                                                                                | An Electron zip whose digest doesn't match `SHASUMS256.txt`                                                                                                                                                                                                                       | `electron-dist`                                                                       |
| Driver, unsigned                                                                                                                                | `LICENSES.chromium.html` removed from `Resources/` by the afterPack hook                                                                                                                                                                                                          | `missing-member`                                                                      |
| Web build                                                                                                                                       | Each in its own run: a GPL-3.0 dependency imported from main, worker-only, or through `new URL`; an MPL-2.0 dependency with no compliance record; a GPL `.wasm` in `public/`; an overwrite after the ledger was written; heic stubbed, its notice truncated, or the asset bundled | `strong-copyleft`, `weak-without-record`, `digest-mismatch`, or the named LGPL reason |
| Server build                                                                                                                                    | The web dist missing                                                                                                                                                                                                                                                              | `missing-part`                                                                        |
| Release job (Linux)                                                                                                                             | The publish check given a CLI archive, an x64 DMG, a modified ZIP, or an unsigned record                                                                                                                                                                                          | `ungated-target`, `digest-mismatch`, `unsigned`                                       |

Notarization isn't exercised in fault runs, because it needs Apple credentials. The publish check refuses records that aren't notarized and stapled, and the first real signed release run is part of acceptance.

## 3. Milestone 1: Electron runtime evidence

### 3.1 Goal

Milestone 1 no longer needs a per-component policy audit. For the exact Electron archive the build uses, it produces three things and documents them in §3.4:

1. **The declared-component record** for the Electron runtime: version, platform, the archive digest verified against `SHASUMS256.txt`, both notice files, and the Electron and Chromium source pointers.
2. **Evidence** that no strong-copyleft component without an exception is compiled into the archive.
3. **Licenses** for Mantle and ReactiveObjC, which ship in the archive but have no entry in `LICENSES.chromium.html`.

### 3.2 Inputs

- **The archive:** `electron-v44.10.1-darwin-arm64.zip`, verified against Electron's `SHASUMS256.txt` for v44.10.1. The copy cached on the development machine has sha256 `687f922034f1e991ab34ed7f47c4cb4e5c5e85e974b0ce155c22ce6d6f699aa3`, which still has to be verified against that file.
- **Its license files:** `LICENSES.chromium.html` (779 entries) and `LICENSE`.
- **Symbols:** the matching symbols archive from the same release, either Breakpad `-symbols.zip` or `-dsym.zip`, verified against the same `SHASUMS256.txt`.
- **README.chromium files** for the candidate directories only, fetched read-only from chromium.googlesource.com at the Chromium tag that Electron 44.10.1 pins.

### 3.3 Method

1. **Identity and source pointers.**
   - Record the archive's digest and the Electron version and platform.
   - Record the `electron/electron` tag `v44.10.1` and its commit, plus the Chromium version and commit that Electron pins at that tag.
2. **Candidates.** Normalize whitespace in each entry's license text, then remove LGPL references and MPL-2.0's "Secondary License" definition. Entries that still contain strong-copyleft text are candidates. The first preliminary scan was whitespace-sensitive and over-matched MPL boilerplate; the normalized scan finds **48** candidates.
3. **A disposition for each candidate**, with evidence:
   - `option`: the entry offers a choice that isn't strong copyleft (a dual or tri licence). The licence text is quoted.
   - `exception`: GPL with a named exception. The exception is named.
   - `mention`: the text names a strong-copyleft piece that this build doesn't compile, for example ffmpeg's GPL-only parts, which Electron's configure excludes. The piece is named, and compile evidence shows it is absent.
   - `not-compiled`: no Breakpad `FILE` record lies under the candidate's directories in any Mach-O of the archive, and decoded `resources.pak` and `chrome_*_percent.pak` have no hit for it.
   - `shipped-strong`: stop, and report to the maintainer.
4. **Compile evidence.** It comes from the Breakpad `FILE` records of every Mach-O in the archive: `Electron Framework`, the helpers, `libffmpeg`, `libvk_swiftshader`, `chrome_crashpad_handler` and `app_shim_loader`. Resource evidence comes from the decoded `.pak` files.
5. **Mantle and ReactiveObjC.**
   - Identify the upstream sources that Squirrel.Mac vendors: `Mantle/Mantle` and `ReactiveCocoa/ReactiveObjC`.
   - Pin the exact commits that Electron's Squirrel.Mac dependency uses at v44.10.1.
   - Take each `LICENSE` text at those commits, and declare both as single components bound to their framework paths and digests.
   - Their bundle metadata names `com.electron.mantle` 1.0 and `com.electron.reactive` 3.1.0 ("Copyright © 2014 GitHub"). The Squirrel entry in the credits (MIT) mentions neither.
6. **Output.**
   - `papilot/licenses/electron/44.10.1-darwin-arm64.evidence.json`, keyed to the archive digest;
   - the declared-component entries;
   - a compliance record;
   - a result table in §3.4, which replaces the preliminary triage below.

### 3.4 Decision and preliminary triage

**Decision (maintainer).** LGPL is acceptable with compliance, and the Electron runtime is one declared component (see the policy at the top). This unblocks the desktop part of Phase A. If milestone 1 finds a `shipped-strong` component, desktop work stops again for a decision.

**Preliminary triage.** This is a read-only scan of the cached archive, not the milestone deliverable. It groups the 48 strong-copyleft candidates as follows:

| Group                                      | Entries                                                                                                                                             | Preliminary disposition                                                                                | Evidence still needed                                                                                                                                 |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android only (26)                          | `play-services-*` (18), `common`, `core-common`, `feature-delivery`, `genai-common`, `genai-prompt`, `googleid`, `review`, Checker Qual             | `not-compiled`: their homepages are Android Maven artifacts                                            | No `FILE` records and no resource hits                                                                                                                |
| Windows only (3)                           | DirectX-Shader-Compiler, ISimpleDOM COM interfaces, Mozilla Windows Cert code                                                                       | `not-compiled`                                                                                         | Symbols                                                                                                                                               |
| Linux or ChromeOS only (9)                 | glibc, gtk, libsecret, libbrlapi, plasma-wayland-protocols, Speech Dispatcher, v4l-utils, Mozilla Personal Security Manager (NSS), ScreenAI Library | `not-compiled`                                                                                         | Symbols; for ScreenAI, also its download path                                                                                                         |
| Choice in the licence text (4)             | JSZip (MIT or GPL-3.0), url_parse (MPL-1.1, GPL-2.0 or LGPL-2.1), hunspell dictionaries (mixed), EasyList (GPL-3.0 or CC BY-SA 3.0)                 | `option`, if they ship at all                                                                          | Read the texts. Check whether each ships; EasyList and the dictionaries are likely runtime downloads.                                                 |
| Shipped; text mentions strong copyleft (4) | WebKit (Blink: BSD plus LGPL-2), ffmpeg (an LGPL-2.1 build), icu, Node.js                                                                           | `mention`: these licence files aggregate notices, and the compiled code is permissive or weak-copyleft | Name each strong-copyleft piece in the text and show it isn't compiled: ffmpeg from Electron's ffmpeg configuration, ICU and Node from `FILE` records |
| Unclear (2)                                | hyphenation-patterns, libusbx                                                                                                                       | unknown                                                                                                | Symbols and resources                                                                                                                                 |

The MPL-2.0 entries (AXE-CORE, Eigen, the `symphonia` crates) are weak copyleft and need nothing beyond the aggregate's notices and source pointer.

## 4. Engine

### 4.1 Reading order (E1)

The definitions are revision 2's (§3.1 there), with one addition.

**Third sustained column.** After a gutter is accepted, look inside each of its two sides for a channel that meets both conditions:

- no row of that side within the band crosses it;
- its support is at least max(3, 0.5·|S|), where _S_ is the accepted gutter's support.

Measure that channel's two sub-sides to the side's own edges: the accepted gutter's edge and the band edge. If both sub-sides are prose and the alignment test holds, the band has three sustained columns, and the page is `single` with `twoColumns = false`.

**Worked examples A–D** are revision 2's real fixtures with their results unchanged:

- A, the R8 table: `single`, 9 lines;
- B, the short right column: `two`, 24 lines;
- C, the in-column table: `two`, 24 lines;
- D, three equal columns: `single`, 12 lines.

The new rule doesn't fire on any of them. In B and C, the left column's prose rows cross the table channel [158, 173]. A and D accept no gutter at all.

**E. 240/150/45 pt with 16 pt gutters.** Courier 10 pt, 12 rows.

- The columns are [36, 276], [292, 442] and [458, 500]. Column 3 holds 7-character lines such as "ab cd e": 3 words, 42 pt wide in a 45 pt column.
- τ = 12, below the 16 pt gutters. `bandL` = 36 and `bandR` = 500.
- Gutter [276, 292]: the left side has extent 240 and fill 1.00 ✓. The right side's extent is 208, and column 2's 150 pt fragments fill 0.72 with at least 3 words ✓. The right side's left edges are flush at 292 ✓. **Accepted.**
- Gutter [442, 458]: the left side's extent is 406, and column 2 fills only 0.37 ✗. **Rejected.**

Revision 2's rule would therefore return `two`, merging columns 2 and 3, which is wrong.

The third-column check on the right side [292, 500] finds the channel [442, 458]:

- no row crosses it, and its support of 12 is at least max(3, 6);
- its sub-sides are 150 pt at fill 1.00 and 42 pt at fill 1.00, both with at least 3 words;
- column 3's left edges are flush at 458.

The result is **`single`, with 12 lines**.

**E′. The mirror of E** (x′ = 612 − x).

- The columns are [112, 154], [170, 320] and [336, 576].
- Gutter [320, 336] is accepted: the right side is 240 at fill 1.00; the left side's extent is 208 at fill 0.72; and the left side's right edges are flush at 320.
- Gutter [154, 170] is rejected: the right side's extent is 406, at fill 0.37.
- The third-column check on the left side [112, 320] finds [154, 170].

The result is **`single`, with 12 lines**.

**Negative control (a documented limitation).** Take a two-column page whose left column is entirely a two-cell table, with cells of at least 3 words and no crossing rows. Geometry can't tell it from three columns, so it stays unsplit, and the fixture asserts that.

**Unchanged from revision 2:**

- the API: `columnRef: {band, column}`, `columnBounds(ref)`, and the consumer call sites (`align.ts:505`, `:563`; `inline.ts:247`, `:879`; `locate.ts:414`, `:738`, `:776`; `round.ts:630`; `effects.ts:1429`);
- the F-RO-1 sweep;
- the negative controls;
- the pdfLaTeX corpora;
- the metamorphic properties, including mirror.

**Mutations to kill:** `width-ratio-25pct` and `no-third-column-check`.

### 4.2 Structural inspection and page identity (E2, closed)

These stay as revision 2 specified:

- eager whole-tree validation at open, including xref generation numbers;
- `EPDFDoc_GetPageObjectNumberByIndex` must match each leaf before any trusted metadata is returned;
- box checks for geometry only;
- fixtures F-PT-1 to F-PT-10.

### 4.3 Budgets, deadline and cancellation (E3)

**Today** (verified at `5cb00cd755`):

- Each page gets its own guard, with `deadlineAt = now() + maxInspectMs` (`pdfInspect.ts:1494`), where `now` is `performance.now()` (`:1015`). The clock is checked on the first step and then every 16th step (`:67`).
- `inflateSync` runs with a `maxOutputLength` (`:803`).
- The caches are unbounded (`:986–988`).
- Dictionary tokenizing (`:308`) and the work done at open don't tick.
- The engine runs in the caller's thread, so nothing can stop an in-flight synchronous job.

**Design.**

```ts
interface InspectJob {
  readonly deadlineAt: number; // performance.now() in the job's thread: monotonic
  readonly maxWorkSteps: number; // aggregate across the open-time work and all pages
  readonly maxDecodedBytes: number;
  readonly maxCacheBytes: number;
}
```

- **One job guard everywhere.** A single job guard is threaded through:
  - the xref parse and the eager page-tree validation at open;
  - the tokenizer, which ticks once per 256 bytes scanned;
  - every filter stage;
  - CMap parsing.

  The deadline is checked at the existing cadence, now in all of these loops. The per-page logical budgets from revision 2 stay.

- **Inflate.** `inflateSync` is a single native call that JavaScript can't interrupt.
  - Its output is capped with `maxOutputLength = min(remaining page bytes, remaining job bytes, 16 MiB)`. A stream that exceeds the cap fails with `budget-exceeded`.
  - Input bytes are charged before the call and output bytes after it. The deadline is checked before and after every call.
  - So the worst-case overrun past the deadline is one capped call.
- **Allocations at open.**
  - Each xref entry and each page-tree node (the leaves array and the visited set) is charged to the job's steps and bytes.
  - `maxObjects` is derived from the file length.
  - Exceeding either limit makes the whole document fail closed, before any page result is produced.
- **Cancellation.** A compare or render job runs in a dedicated `worker_threads` Worker started by `runCompareJob(input, {signal, timeoutMs})`.
  - The parent arms a timer for `timeoutMs`.
  - On abort or timeout, the parent calls `worker.terminate()`. That stops JavaScript at the next safe point: immediately inside a JS loop, or as soon as a native call returns. The job then resolves to `{ok: false, reason: "cancelled" | "deadline-exceeded"}`, with no partial result.
  - Each job gets a fresh worker. PDFium's WASM state lives in the worker, so termination discards it.
  - The in-worker deadline still yields a clean `deadline-exceeded` result for pages when the job finishes in time; termination is the backstop.
- **Caches.** Each job has one byte-capped LRU. Failures caused by the budget or the deadline are never cached.

**Tests:**

1. **Aggregate exhaustion:** later pages fail closed, and earlier results are unchanged.
2. **Cold vs warm order:** pages processed 0..n and n..0 give identical results.
3. **No cached budget failures:** a page that failed on budget succeeds when retried with a fresh budget.
4. **Cache cap:** eviction under the byte cap doesn't change results.
5. **Injected clock:** the clock passes the deadline after the first successful check. This kills `clock-first-tick-only`.
6. **Real cancellation.** `runCompareJob` runs on a slow but valid fixture (about 200k tiny objects in object streams, with raised budgets), and the test aborts after the worker posts `started`. Then:
   - the promise settles as `cancelled` within 1 s;
   - the worker's `exit` event fires;
   - the next job on the same runner succeeds.
7. **Real deadline:** the same fixture with `timeoutMs: 200` resolves to `deadline-exceeded`, with no partial result.
8. **Caps at open:**
   - an xref `/Size` of 10^8 in a small file fails closed without allocating;
   - a page tree with 10^6 leaves is charged and fails on budget.
9. **Fuzz** termination.

### 4.4 Probe (E4)

The design is revision 2's §3.4. Phase A covers two modes:

- **source**;
- **the packaged Electron `.app`**, with the bytes actually loaded hashed and compared with the ledger.

The SEA and packed-CLI modes arrive with those targets. The parent still converts a timeout, a crash, or malformed output into `ok: false`.

## 5. Desktop staged install (pnpm)

**Status.** The failure is pre-existing on main, and the reproduction is still unverified. During this revision, `pgrep -x pnpm` returned PID 20069, another install that this task didn't start.

**The command, identical on both trees.** Run it from a clean checkout of each tree, with no other pnpm process running:

```sh
pnpm_config_frozen_lockfile=true pnpm_config_offline=true \
  node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --keep-stage --verbose
```

For each tree, record:

- the commit;
- the pnpm and vp versions;
- the exit status;
- the first `ERR_PNPM_*` code;
- the stage `package.json`'s `packageManager`;
- whether the stage contains a `pnpm-lock.yaml`.

| Tree   | Commit       | Result                  |
| ------ | ------------ | ----------------------- |
| main   | `aff49c9054` | Not run yet (pnpm busy) |
| branch | `5cb00cd755` | Not run yet (pnpm busy) |

**Branch acceptance:** the unconditional gate produces a verified `desktop-mac-arm64.verification.json` from a clean staged install.

**Issue draft**, to be filed as a separate packaging issue:

> **Desktop staged production install fails under frozen-lockfile mode**
>
> `build-desktop-artifact.ts` copies the root `packageManager` into the stage manifest but no lockfile, then runs `vp install --prod` (`STAGE_INSTALL_ARGS`, `:986`). When frozen mode reaches the stage (for example through `pnpm_config_frozen_lockfile=true`), pnpm 12's env installer raises `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` for `packageManagerDependencies`. The same pattern exists in the CLI archive stage (`build-cli-archive.ts:182`).
>
> Repro: the command above, on main and on the branch. Record the results in the table.
>
> Proposed fix: derive a frozen stage lockfile from the reviewed root resolution, either from a committed stage importer deployed with `pnpm deploy --prod` or by projecting the root lockfile's subgraph. Then install with `--frozen-lockfile --offline`. Don't use `--no-frozen-lockfile`.
>
> Acceptance: a clean macOS arm64 staged install, frozen and offline, on both trees.

## 6. Later phases (release-blocked until gated)

These targets stay in the product, but the publish check rejects them. Each entry lists the requirements known so far; revision 2 (`ecceb78222`, §1) has the fuller drafts. The class-based policy and compliance records (§2.8–2.9) apply to all of them.

- **SEA executable.**
  - The gate covers the bootstrap graph plus the actual embedded asset map.
  - **Embedded key-set verification:** the SEA blob (`NODE_SEA_BLOB`) is read back out of the built executable, and its keys and bytes are compared with the recorded `cliAssets` map.
  - **Positive control:** a `.txt` file in `cliAssetDir` isn't embedded, because the filter keeps only `.mjs`, `.wasm` and `.LICENSE`, so it must pass. An extra `.mjs` _is_ embedded, so it must fail without a binding.
  - **Node byte provenance:** the Node binary's digest equals the entry in nodejs.org's `SHASUMS256.txt` for `engines.node` and the platform.
  - The Node runtime becomes a declared component with its notice.
- **Standalone CLI archive and npm launcher.**
  - Members are checked after signing.
  - The stage graph is captured before the cleanup at `build-cli-archive.ts:218`.
  - The `resource-monitor/` directory gets a Cargo ledger.
  - **libatomic** is declared as `GPL-3.0-or-later WITH GCC-exception-3.1`, with byte provenance: the `.deb`'s digest is checked against the Ubuntu archive index, the extracted `libatomic.so.1` against the package's `md5sums`, and the dpkg version and source are recorded.
  - `SHA256SUMS` is covered.
  - The npm launcher publishes only once the archives it fetches are gated.
- **Windows.**
  - The NSIS installer wrapper;
  - the `server.asar` sidecar;
  - the `jsign` transform, with a proof that only the Authenticode signature changed;
  - the nested WSL CLI archive;
  - an Electron declared component for the win32 archives.
- **Linux.**
  - The AppImage runtime (1.0.3) and the deb control files, as declared wrapper parts;
  - `linux-after-pack.ts`;
  - the Cargo capture helpers;
  - `browser-secret` (C);
  - the GNOME extension;
  - patchelf;
  - an Electron declared component for the linux archives.
- **macOS x64.**
  - The same checks as arm64, with its own Electron declared component and evidence.
  - It's built on arm64 runners, so the compile cache is skipped, and the required-part rule for `compile-cache` has to account for that.
- **Mobile native**, in both embedded and dev-client profiles.
  - The Metro guard runs at both resolution and serialization, with a success-only cache scoped per build and policy.
  - WebView producer sidecars.
  - The resolved Gradle classpath (Licensee), including **AAR embedded components**: `jni/**/*.so`, `classes.jar` and `libs/*.jar` inside each AAR are inspected and declared.
  - CocoaPods, from `Podfile.lock` and the acknowledgements, including **vendored binaries resolved through podspec inputs** (`vendored_frameworks`, `vendored_libraries` and `source_files`, via `pod ipc spec`).
  - First-party vendored inputs, such as `t3-highlights/Vendor` and `ghostty-vt.xcframework`.
  - The lockfile closure of the mobile importer.
  - **Receipts per OS:** the Gradle task's receipt on Android and the Xcode phase's receipt on iOS, each tied to the build ID and the policy digest.
  - Forced rebundling.
  - Mobile notices that include native components (R8.5c).
  - **LGPL absence**, which now follows from the D4 rule: Metro bundles every module, so an LGPL JS component can't stay un-bundled. Importing heic-to or lamejs fails with `lgpl-not-verbatim`, both in app JS and through the WebView producer.
  - The EAS `post-install` hook placement.
- **Mobile OTA (EAS Update).** A Metro guard receipt from the export, plus a publish check on the exact digests of the update bundle.
- **Hosted web.** Either build with `vercel build` and deploy with `vercel deploy --prebuilt` from the verified web dist, or keep it blocked (Q5).
- **Installer wrappers beyond DMG** (revision 2's Q4).

## 7. Findings map

**Review of revision 2:**

| Finding                           | Where                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| S1 Scope                          | §1, §6                                                                                |
| S2 Unconditional desktop gate     | §2.3–2.5; the unsigned changed-ASAR fault run in §2.11 (b)                            |
| S3 Transforms can't launder bytes | §2.3; the Mach-O replacement and `file:` branding fault runs in §2.11 (b)             |
| S4 Electron inventory             | Maintainer decision: the policy at the top, §2.8–2.9, §3.4. Milestone 1 evidence: §3. |
| S5 Engine                         | §4.1 (E, E′), §4.3                                                                    |
| S6 pnpm                           | §5                                                                                    |

**Earlier findings.** Revision 2's map (`ecceb78222`, §2) still holds, with its dispositions closed as D10, except that **R6 ("exactly four entries") is superseded** by the class-based policy. Rows are assigned to phases as follows:

- **Phase A:**
  - R1.1–R1.7;
  - R4.5 and R4.7;
  - R5.5a, R5.5c–h, R5.6, R5.7;
  - R7.1 (web, server and desktop), R7.2's budget part, R7.5–R7.7;
  - R8.1a–e (desktop stage), R8.2b, R8.3's budget part, R8.6, R8.7;
  - R9.2a, R9.3, R9.4a–b, R9.5–R9.9;
  - R10.2, R10.4, R10.5, R10.6a, R10.7a–c (web and desktop), R10.8;
  - R11: truncated notices, short right column, `/Count`, desktop pnpm;
  - D1 (web, server and desktop), D3, D4, D5 (desktop stage and Electron), D7, D8, D9, D12;
  - R5.5b for the desktop stage.
- **Later phases:**
  - mobile: R8.5a–c, R9.1a–c, R9.2c, R10.3, R10.6b (Expo autolinking on Windows), R11 Direction 1–5, D2, and the mobile parts of D6;
  - SEA and CLI: R5.5b for the CLI stage, the CLI parts of R8.1, the SEA and CLI parts of D1, D5's CLI stage and libatomic, and the `.txt` positive control;
  - Windows and Linux: their parts of D1.
- **Moot (unchanged):** the source-map items.

## 8. Open questions

| #   | Question                                                                                                                                                                                                                                | Recommendation                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | How should licenses outside the maintainer's lists be classified when they come up? Candidates: OFL-1.1 (likely, for bundled web fonts), MPL-1.1, CDDL-1.0/1.1, EPL-1.0, CC-BY-SA (data). Until classified they are `unknown` and fail. | **Classify OFL-1.1, MPL-1.1, CDDL and EPL-1.0 as weak copyleft**, with the same compliance obligations; they are file- or font-level copyleft. **Leave CC-BY-SA `unknown`** until a real case appears. Maintainer decision. |
| Q2  | LGPL code inside a native binary other than the Electron runtime (for example statically linked into a `.node` addon) can't be replaced by the user. Is it allowed?                                                                     | **Allow it only as a separate dynamic library** whose path its declaration records; fail static embeds. Maintainer decision.                                                                                                |
| Q3  | The inherited `release.yml` builds and publishes every platform, so the publish check fails every run. How should only gated targets be released?                                                                                       | **Add a Papilot release workflow** that calls `release-desktop.yml` for macOS arm64 only and runs the publish check before publishing. Leave upstream's `release.yml` untouched for merges. The maintainer decides timing.  |
| Q4  | How should the frozen stage lockfile be derived (revision 2's Q5)?                                                                                                                                                                      | **Spike (a):** a committed stage importer deployed with `pnpm deploy --prod`. **Fallback (b):** a projection of the root lockfile.                                                                                          |
| Q5  | Hosted web: gate it in Phase A by switching to `vercel deploy --prebuilt` from the verified dist, or leave it blocked?                                                                                                                  | **Leave it blocked in Phase A**, since that's the smallest change. Revisit once the web target is gated.                                                                                                                    |
| Q6  | Which Developer ID Team ID does `policy.release.teamId` pin? Is notarization meant to use the App Store Connect API key already wired into `release-desktop.yml`?                                                                       | **Confirm both.**                                                                                                                                                                                                           |

## 9. Milestones and acceptance (Phase A)

**Order:**

1. **M1:** the Electron runtime evidence, the declared-component record, and the Mantle and ReactiveObjC licenses, documented in §3.4. A `shipped-strong` finding stops desktop work and goes to the maintainer.
2. **M2:** the verifier (readers and ledger matching), the class-based policy with compliance records, the Rolldown producer, the web target end to end, and the publish check. Line counts and seam sizes are measured here.
3. **M3:** the server tree, and ledger transport across jobs.
4. **M4:** macOS arm64 desktop: stage capture (which needs §5 fixed), the afterPack and sign hooks, the driver gate, and the verification record.
5. **E:** the engine work in §4, in parallel with M2–M4.
6. **During implementation:** `docs/papilot/development.md` is updated to the class-based policy.

**Acceptance:**

1. M1's evidence is in §3.4 and shows no shipped strong copyleft without an exception. The declared-components file and the compliance records exist and are reviewed.
2. Desktop end to end:
   - a clean macOS arm64 build through the real driver produces a verified record on the unsigned path;
   - a release-CI run produces a signed, notarized and stapled record;
   - the publish check accepts exactly the DMG, the ZIP, their blockmaps and the arm64 `latest-mac.yml` entries, and rejects every other asset.
3. Every fault run in §2.11 (b) fails with its reason.
4. The unit checks kill every named mutation.
5. Engine:
   - A–E′, F-RO, F-PT and the E3 tests, including real cancellation, are green;
   - the 292 existing tests stay green;
   - the compare/render median of about 205 ms is reported, not gated.

## Appendix A: Facts verified for revision 3

Revision 2's Appendix A still holds. In addition, at `5cb00cd755`:

- **app-builder-lib 26.16.1** (pinned in `pnpm-workspace.yaml`; the local patch touches NSIS only):
  - `doSignAfterPack` calls `emitAfterSign` only when `signApp` returned true; otherwise it warns that `afterSign` was skipped (`out/platformPackager.js:337–343`).
  - The order inside `pack` is: copy the app files, compute ASAR integrity, `beforeCopyExtraFiles`, `extraResources` and `extraFiles`, `afterPack`, the sanity check, fuses ("MUST be flipped right before signing"), then signing (`:220–258`).
  - On macOS, `sign()` returns false when it finds no identity, and after signing it notarizes unless `mac.notarize === false` (`out/macPackager.js:322–349`, `out/mac/MacTargetHelper.js:256–268`).
  - On macOS, `retainElectronLicenseFiles` moves the dist's `LICENSE` to `Contents/Resources/LICENSE.electron.txt` and `LICENSES.chromium.html` to `Contents/Resources/LICENSES.chromium.html`. A missing source file is tolerated silently, which is why both are required members (`out/electron/ElectronFramework.js:234–253`).
- **@electron/fuses 1.8.0:**
  - the sentinel is `dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX`;
  - the wire is a version byte and a length byte followed by the fuse bytes, whose states are 0x30, 0x31 and 0x72;
  - `resetAdHocDarwinSignature` runs `codesign --sign - --force --preserve-metadata=…` on the `.app`.
- **The desktop driver:**
  - runs electron-builder as a CLI subprocess (`build-desktop-artifact.ts:4383`);
  - on the unsigned path sets `CSC_IDENTITY_AUTO_DISCOVERY=false` and removes the signing and notarization credentials (`:4332–4338`);
  - sets `mac.sign` to `scripts/sign-macos.ts`, which calls `@electron/osx-sign`, only when signing (`:2975`);
  - sets `resetAdHocDarwinSignature` for unsigned mac builds (`:2883`);
  - builds the mac targets `dmg` and `zip` (`:2938`), with an `/Applications` link among the DMG contents (`:2987–3006`);
  - applies the web branding in place (`:4100`);
  - copies the artifacts after `validateMacPackagedPayload` (`:4415–4418`).
- **The afterPack hook** `prepare-server-compile-cache.cjs` runs the packaged executable as Node to write a prepared server compile cache under `Resources/`. It skips cross-arch targets, and also skips when `T3CODE_DESKTOP_UNTRUSTED_BUNDLE=true`.
- **Release workflows:**
  - `build_bundle` copies `.vite/manifest.json` to `vite-manifest.release.json`, and uploads `apps/server/dist` and `apps/desktop/dist-electron` as `js-bundle` (release.yml:605–623).
  - `release-desktop.yml` downloads and restores that bundle (`:278–291`), and applies the web branding for the CLI archive (`:324–330`).
  - The `release` job publishes the DMG, ZIP, AppImage, deb and exe files, the blockmaps and yml files, the CLI tarballs, an optional APK, and `SHA256SUMS` (`:925–945`).
  - `build_web` re-resolves the lockfile (`:1240`), and Vercel builds the web app from source (`:1268`).
- **The Electron 44.10.1 darwin-arm64 zip** (cached copy sha256 `687f9220…6f699aa3`):
  - It contains:
    - `Electron Framework` (203,655,824 bytes);
    - `libffmpeg.dylib` and `libvk_swiftshader.dylib`;
    - `chrome_crashpad_handler` and `app_shim_loader`;
    - four helper apps;
    - the Squirrel, Mantle and ReactiveObjC frameworks;
    - `resources.pak` and `default_app.asar`;
    - `LICENSE` ("Copyright (c) Electron contributors", "Copyright (c) 2013-2020 GitHub Inc.");
    - `LICENSES.chromium.html` (779 entries).
  - The framework bundles report `com.electron.mantle` 1.0, `com.electron.reactive` 3.1.0 and `com.github.Squirrel` 1.0.
  - The Squirrel credits entry is MIT, with homepage `github.com/Squirrel/Squirrel.Mac`, and doesn't mention Mantle or ReactiveObjC.
- **The engine** has no worker around compare jobs; the only child process in `src/` is the probe.
