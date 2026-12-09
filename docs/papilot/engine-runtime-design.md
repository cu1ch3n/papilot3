# Engine runtime: design and plan (phase 1, revision 4)

This is a design document only; no fixes are implemented. Line references are to `5cb00cd755` unless they say `main` (origin/main at `aff49c9054`) or name a package version.

Revision 4 is the final design round. It folds the nine items from the review of `d043adc99c` into revision 3; none of them needs new architecture. After a short focused check, implementation starts.

**Closed in earlier rounds, kept as written:**

- the LGPL contract (D4);
- page identity (D7);
- the findings dispositions (D10);
- dropping line and suite-time quotas (D12);
- not relying on `afterSign` (the driver gate);
- the three-column counterexample and its mirror;
- the `file:`/`link:` branding case;
- the rules for shipped LGPL and MPL JavaScript.

The later phases are retained in §6.

**License policy** (maintainer decision):

- **Strong copyleft is denied:** GPL, AGPL, SSPL and similar. A strong-copyleft license with a runtime or linking exception is allowed only through an explicit declaration that names the exception. libatomic's `GPL-3.0-or-later WITH GCC-exception-3.1` is the known case.
- **Weak copyleft is allowed with compliance:** LGPL-2.0, LGPL-2.1, LGPL-3.0, MPL-2.0, and EPL-2.0 if it comes up.
  - The obligations are an exact notice, and a source pointer at the exact version.
  - LGPL modules that we distribute as JS packages (heic-to, lamejs) must also stay verbatim, un-bundled and replaceable: the D4 contract.
- **The Electron runtime is one declared component**, pinned by Electron version and platform archive digest.
  - It ships Electron's `LICENSE` and `LICENSES.chromium.html` unmodified, with source pointers to the matching Electron release and the matching Chromium release.
  - libffmpeg folds into it.
  - Policy needs no per-component audit. It does need pinned evidence that no strong-copyleft component without an exception is compiled into the darwin-arm64 archive (§3).
- **Unknown licenses fail** (deny by default).
- **MuPDF** stays out, and the PDF backend stays behind the engine's PDF adapter.
- **Build-time-only tools** pass by classification.
- **The engine LICENSE** keeps "Copyright (c) 2026 Cui Chen" above "Copyright (c) 2026 Papilot contributors".

`docs/papilot/development.md` is brought in line with this policy during implementation.

## 0. Summary

1. **Phase A** is web and server, as they ship inside the desktop app, plus macOS arm64 desktop. It consists of:
   - one member verifier, with directory, ASAR, ZIP and DMG readers;
   - small producer adapters;
   - a publish check and a promotion gate. The release is published only after the remote draft's asset names, sizes and digests exactly equal the verified set.
2. **Every other target is release-blocked:**
   - SEA;
   - the standalone CLI and its npm launcher;
   - Windows, Linux and macOS x64;
   - mobile native builds, including the Nitro TestFlight upload;
   - mobile OTA updates, including both PR-preview EAS Update workflows;
   - the hosted web deploy.

   These features stay in the product until they're gated; the maintainer decides release timing.

3. **The desktop gate is unconditional.** The packaging driver verifies the finished `.app`, the DMG and the ZIP after electron-builder exits, on both the signed and the unsigned path.
4. **Transforms can't launder bytes.**
   - Every transform verifies its input digests before it runs.
   - Signing gets a load-command-aware Mach-O comparison per slice, with permitted size changes derived rather than assumed.
   - Fuses must produce exactly the vector the builder config implies.
   - Branding sources must be reviewed first-party files.
   - `ElectronTeamID` is staged before the snapshot, so signing doesn't rewrite `Info.plist`.
5. **Update metadata.**
   - An arm64-only `latest-mac.yml` is generated from the verified record.
   - Each blockmap is verified against its archive.
   - The expected file set is channel-specific: preview releases carry no update metadata.
6. **Class-based `decide()`.**
   - `OR` evaluates every branch.
   - Deprecated SPDX ids are mapped through a reviewed table.
   - `WITH` passes only as a reviewed license/exception pair.
   - Obligations are collected from every weak leaf.
   - Native declarations are exact by component, version, path and digest.
7. **Milestone 1** is an implementation deliverable: a candidate table in which every row cites affirmative pinned evidence (GN targets and configs, `args.gn`, or resource inputs). Unresolved rows block the desktop release, not the design.
8. **Engine.**
   - The rules for which outcome wins when abort, timeout, worker reply and exit coincide are defined, and late replies are discarded.
   - A job-deadline expiry has one outcome, whichever path detects it.
   - A test aborts after a real parser checkpoint.
   - Native inflate has no wall-clock bound beyond worker termination, and the doc says so.
9. **pnpm.** The stage failure is reproduced; the full-driver results are pending (§5).

## 1. Phase A scope

### 1.1 Targets

| Target               | Final tree                                                                                                                          | Required parts                                               | Gate                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| web-client (nested)  | `apps/web/dist` after every Vite hook, including the branding plugin's `closeBundle` overwrites (`apps/web/vite.config.ts:569`)     | `web-client`                                                 | A Vite `closeBundle` hook with `{order: "post", sequential: true}`, registered last |
| server-tree (nested) | `apps/server/dist` after `runServerBuild` has copied `client/` and applied the icon overrides (`apps/server/scripts/cli.ts:98–118`) | `server-bundle`, `runtime-assets`, `web-client` at `client/` | End of `runServerBuild`; a missing web dist fails                                   |
| desktop-mac-arm64    | The `.app` under `stageDistDir/mac-arm64/`, and the members of the DMG and the ZIP                                                  | §1.4                                                         | The driver, after electron-builder exits (§2.6)                                     |

Nested targets are verified where they are built, for fast feedback, and again as members of the desktop app. Only the desktop gate is authoritative.

### 1.2 Publication: expected assets, publish check, promotion gate

**Expected assets.** They depend on the release channel (`resolveDesktopUpdateChannel`):

| Channel            | Expected assets, all for arm64                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| stable and nightly | `<prefix>-<version>-arm64.dmg` and `.zip`, their two `.blockmap` files, and `<channel>-mac.yml`                                                    |
| preview            | the DMG and the ZIP only, with no blockmaps and no update manifest. This matches the inherited "Refuse updater metadata on preview releases" step. |

**Flow**, run in the Papilot release workflow (Q3):

1. **Desktop job.** The driver gate (§2.6) writes `desktop-mac-arm64.verification.json`. The upload step's `artifact-id` and `artifact-digest` outputs become job outputs.
2. **Release job: publish check** (`papilot/scripts/licenses/publish-check.ts`).
   1. Download exactly the artifact with that ID.
   2. Bind the record:
      - `commit` equals the release commit;
      - `runId` equals the current run;
      - `target` is `desktop-mac-arm64`;
      - `policyDigest` equals the policy at the release commit;
      - `signing` is `developer-id`, with `notarized` and `stapled` both true. Unsigned records are never published.
   3. Recompute each file's sha256 and compare it with the record.
   4. Re-verify the ZIP member by member against the record's `.app`. The release job runs on Linux, so the DMG is checked by digest only.
   5. Verify both blockmaps against their archives, and generate the update manifest (§1.3).
   6. Write `release.verification.json`, containing: the tag, commit, channel and version; the desktop artifact ID and digest; the expected assets as `{name, size, sha256}`; and the manifest's sha256.
   7. Any file outside the expected set is rejected with `ungated-target`.
3. **Draft upload.** The release is always created or updated as a **draft**, and exactly the expected filenames are uploaded: an explicit list, never globs. An asset with the same name is replaced.
4. **Promotion gate**, `publish-check --promote`.
   - List the draft's remote assets with the GitHub API: name, size, and the `digest` field (or download and hash the asset when `digest` is absent).
   - Require the set of remote names to equal the expected set exactly, with each size and sha256 equal to `release.verification.json`.
   - Only then run `gh release edit --draft=false`. Otherwise the job fails and the draft stays private.

**Why.** Today a stable release publishes in one step from globs, and a prerelease is promoted with `gh release edit --draft=false` (release.yml:1028–1034). Promotion exposes every asset already on the draft, so a retry can leave a stale DMG or ZIP from an earlier attempt in place. The promotion gate closes that.

**Every other publication step** runs the publish check with no gated target, so each one is rejected:

- the inherited `release` job's "Publish release", "Publish first release" and "Publish prerelease" steps (`:990`, `:1007`, `:1028`);
- `update_feed`;
- `publish_cli` (the npm launcher fetches CLI archives);
- `publish_aur`;
- `build_web` and `deploy_web`: Vercel builds from source after `vp install --lockfile-only` re-resolves the lockfile (`:1240`, `:1268`);
- the Android APK mirror step;
- the mobile EAS production build, submit and update workflow (`mobile-eas-production.yml:295`);
- **the Nitro TestFlight upload** (`mobile-nitro-cd.yml:260`);
- **both PR-preview EAS Update workflows**: `mobile-eas-preview.yml` (`eas update`, `:128`, `:248`) and `mobile-eas-preview-fork.yml` (`:279`, triggered by `pull_request_target`).

### 1.3 Update metadata

- **Generation.** The inherited merger needs both architectures: `merge-release-update-manifests.ts:33–36` throws when either the arm64 or the x64 manifest is missing. Phase A replaces it with `papilot/scripts/release/mac-arm64-manifest.ts`, which works like this:
  - It generates `<channel>-mac.yml` from the verified record only. That covers `version`, `files[]` (the ZIP and the DMG, each with url, sha512 and size), `path`, `sha512` and `releaseDate`.
  - It compares that field by field with the arm64 manifest electron-builder produced in the desktop job; any difference fails.
  - The generated bytes are the ones published, and their sha256 goes into `release.verification.json`. The promotion gate compares the remote manifest with exactly those bytes.
- **Binding.**
  - The manifest's `version` equals the record's version and the release version.
  - Its filename matches the channel.
  - It names only the verified ZIP and DMG.
  - A preview release must carry no manifest.
- **Blockmaps.** Each blockmap is decompressed and parsed, using electron-builder's blockmap format and the checksum algorithm its header names. Its chunk sizes must sum to the archive's size, and each chunk checksum is recomputed over the archive's bytes. The blockmap's own sha256 is then recorded.

### 1.4 Desktop parts (macOS arm64)

| Part                     | Location in the `.app`                                                                                                                                                                                                                                                                  | Producer                                                                                                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desktop-shell`          | `app.asar` → `apps/desktop/dist-electron/**`                                                                                                                                                                                                                                            | The seven Rolldown pack entries (`apps/desktop/vite.config.ts:90–194`)                                                                                                                                         |
| `server-tree`            | `app.asar` → `apps/server/dist/**`, plus the unpacked fonts and `.glb` files under `app.asar.unpacked/`                                                                                                                                                                                 | Nested target                                                                                                                                                                                                  |
| `server-runtime-deps`    | `app.asar` → `node_modules/**`, and `app.asar.unpacked/node_modules/**`                                                                                                                                                                                                                 | The desktop stage's pnpm graph, captured before any cleanup                                                                                                                                                    |
| `cursor-sdk-platform`    | `Resources/node_modules/@cursor/**`                                                                                                                                                                                                                                                     | Relocated stage packages (`build-desktop-artifact.ts:1461`)                                                                                                                                                    |
| `electron-runtime`       | Everything that comes from the Electron dist zip, after renames, the plist rewrite and locale pruning. This includes `libffmpeg.dylib`, the helper apps, the Squirrel, Mantle and ReactiveObjC frameworks, and `Resources/LICENSE.electron.txt` and `Resources/LICENSES.chromium.html`. | The verified Electron zip, as one declared component (§2.10)                                                                                                                                                   |
| `resource-monitor`       | `Resources/resource-monitor/**`                                                                                                                                                                                                                                                         | Cargo ledger                                                                                                                                                                                                   |
| `apple-speech`           | The Swift helper under `Resources/`                                                                                                                                                                                                                                                     | First-party source. Its dynamic dependencies must be on a pinned list of system libraries.                                                                                                                     |
| `compile-cache`          | What `generatePreparedServerCache` writes under `Resources/`                                                                                                                                                                                                                            | The afterPack hook. The output is generated; its inputs are the verified server chunks and the packaged Electron binary.                                                                                       |
| `app-metadata`           | `Info.plist` files, `icon.icns`, `PkgInfo`, `app-update.yml`                                                                                                                                                                                                                            | electron-builder transforms, from first-party configuration. On the signed path, this includes `ElectronTeamID = policy.release.teamId`, staged through `mac.extendInfo` before the afterPack snapshot (§2.3). |
| `signature`              | `**/_CodeSignature/CodeResources`, `Contents/CodeResources` (the staple), `embedded.provisionprofile`                                                                                                                                                                                   | The sign hook, or the ad hoc fuse reset on the unsigned path                                                                                                                                                   |
| `dmg-wrapper` (DMG only) | `.background/*`, `.DS_Store`, `.VolumeIcon.icns`, and `Applications → /Applications`                                                                                                                                                                                                    | A first-party background, rendered by `sips` from the staged SVG (`build-desktop-artifact.ts:2611`), placed by electron-builder's DMG layout (`:2987–3006`)                                                    |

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
  - **Integrity:** the `ElectronAsarIntegrity` hash in `Contents/Info.plist` must equal the sha256 of the ASAR header.
- **zip.** Reads the central directory, with the Unix mode taken from the external attributes (symlinks and the executable bit), and computes each digest while streaming. Entries with `..`, absolute paths, duplicates or encryption are rejected.
- **dmg** (macOS only). Mounts the image with `hdiutil attach -readonly -nobrowse -noautoopen -mountpoint <fresh temp dir>`, keeping hdiutil's checksum verification on. It then runs the dir reader and detaches with `hdiutil detach` in a `finally`.

**Symlinks** must resolve inside their root. The one exception is the declared `Applications → /Applications` member of the DMG.

**App identity.** `appTreeSha256` is a Merkle digest over the sorted members. The DMG and the ZIP must each contain exactly one `.app` whose members equal the verified `.app`, plus the declared wrapper in the DMG.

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
  - Every owner passes `decide()` (§2.10).
- **Reason codes:** `unclaimed-file`, `digest-mismatch`, `conflicting-owner`, `missing-part`, `missing-member`, `stale-ledger`.

### 2.3 Transforms

**Rule.** Before a transform runs, it recomputes the digests of its inputs and compares them with the ledger, or with the previous transform's recorded outputs. Afterwards it records its outputs. Transforms inside electron-builder are bracketed: the hook before them records the inputs, and the check after them enforces the output contract.

| Transform                                                                                                                                                                | Runs in                                                                                                                           | Input check before                                                                                                                                                                                                                            | Output contract after                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`: the vite-manifest copy and restore                                                                                                                          | `build_bundle`, then the desktop job                                                                                              | The ledger is written after the copy is staged                                                                                                                                                                                                | After "Restore web asset manifest", the tree equals the ledger: `client/.vite/manifest.json` is present with its recorded digest, and `vite-manifest.release.json` is gone                                                                                                                                                                                                                                                                                                                  |
| `brand-overwrite`                                                                                                                                                        | `applyWebBrandAssets` (`build-desktop-artifact.ts:4100`), and release-desktop.yml's "Apply web client branding" step (`:324–330`) | The target's current digest equals the ledger. The source's realpath lies inside `policy.brandingRoots`: repo-relative, first-party, under no pnpm-reported package root and no `file:` or `link:` root, with no symlink hop out of the root. | The new bytes equal the source bytes. Records `{source, before, after}`.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `stage-assembly`                                                                                                                                                         | The driver                                                                                                                        | Producer ledgers are verified when mounted                                                                                                                                                                                                    | Writes the stage ledger. The stage gate runs before electron-builder starts.                                                                                                                                                                                                                                                                                                                                                                                                                |
| electron-builder pack: ASAR pack, Electron copy, renames, plist rewrite (including the staged `ElectronTeamID`), locale pruning, the license-file move, `extraResources` | electron-builder                                                                                                                  | The stage gate                                                                                                                                                                                                                                | Verified in the afterPack hook                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `compile-cache`                                                                                                                                                          | The afterPack hook                                                                                                                | The pre-hook tree equals the stage ledgers plus the Electron zip, with electron-builder's recorded transforms                                                                                                                                 | Outputs only under the declared cache directory. The hook takes the **afterPack snapshot** last; nothing writes between the snapshot and the fuse step.                                                                                                                                                                                                                                                                                                                                     |
| `electron-fuses`                                                                                                                                                         | app-builder-lib `doAddElectronFuses`                                                                                              | The afterPack snapshot                                                                                                                                                                                                                        | §2.5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `codesign`                                                                                                                                                               | The sign hook `scripts/sign-macos.ts` (`@electron/osx-sign` 2.7.0), signed path only                                              | The tree equals the afterPack snapshot plus the exact fuse delta                                                                                                                                                                              | Non-Mach-O bytes are unchanged, `Info.plist` included, and every Mach-O passes §2.4. The only additions allowed are `_CodeSignature/CodeResources` at bundle roots and an `embedded.provisionprofile` equal to the declared profile. Then `codesign --verify --deep --strict --verbose=2` must pass, and the identity must match: the leaf `TeamIdentifier` equals `policy.release.teamId`, with the chain Developer ID Application → Developer ID Certification Authority → Apple Root CA. |
| `notarize` and `staple`                                                                                                                                                  | The sign hook, after the codesign checks (`mac.notarize: false`, so electron-builder's own notarization is skipped)               | The tree equals the post-sign record                                                                                                                                                                                                          | `xcrun stapler validate` passes, and `spctl --assess --type execute` reports a notarized Developer ID. The staple adds only `Contents/CodeResources`. The submission ID is recorded.                                                                                                                                                                                                                                                                                                        |
| `dmg` and `zip`                                                                                                                                                          | electron-builder targets                                                                                                          | n/a                                                                                                                                                                                                                                           | The driver gate: the members equal the verified `.app`, plus the wrapper for the DMG                                                                                                                                                                                                                                                                                                                                                                                                        |

**`ElectronTeamID`.** osx-sign 2.7.0's automatic-entitlements step reads `ElectronTeamID` from the app's `Info.plist`. When the key is absent, it writes the value itself, taken from the provisioning profile (which the driver supplies when passkey signing is configured) or parsed from the identity name. That write would be a non-Mach-O change during signing. So on the signed path the driver stages `ElectronTeamID = policy.release.teamId` through `mac.extendInfo`, before the afterPack snapshot. osx-sign then finds the key and leaves `Info.plist` alone. A staged value that differs from the identity's Team ID fails the identity check.

**Unsigned path.** The driver sets `CSC_IDENTITY_AUTO_DISCOVERY=false` (`build-desktop-artifact.ts:4333`), so `sign()` finds no identity and returns false. Neither the sign hook nor `afterSign` runs, and the driver checks the fuse and ad hoc contracts itself after electron-builder exits.

### 2.4 Mach-O signature-only proof

`codesign --remove-signature` isn't the proof. A re-signed Mantle differed from its input only in `__LINKEDIT.vmsize` (0x4000 versus 0x8000), and comparing stripped copies hides exactly that class of change. The proof is instead a load-command-aware comparison of the input _P_ (from the afterPack snapshot plus the fuse delta) with the output _Q_, one slice at a time.

**Fat container**, when present:

- The magic and `nfat_arch` are equal.
- For each arch, `cputype`, `cpusubtype` and `align` are equal, and the arches are in the same order.
- Q's slice offsets are derived as each offset = roundUp(previous offset + previous size, 2^align), with the first one taken from P's. Q's must equal the derived values.
- The padding between the header and the first slice, and between slices, is all zero bytes.
- Q's file length equals the last offset plus the last size.

**Each slice:**

1. **The header.** `magic`, `cputype`, `cpusubtype`, `filetype` and `flags` are equal.
2. **The load commands.** Q's commands equal P's byte for byte, in order, with exactly two permitted differences:
   - `__LINKEDIT`'s `filesize` and `vmsize`;
   - `LC_CODE_SIGNATURE`, which may be changed (`dataoff` and `datasize`) or, if P had none, added as the last command.
3. **An added command.** Q's `ncmds` equals P's plus 1 and its `sizeofcmds` equals P's plus 16, and the 16 bytes the new command occupies were zero padding in P, between the end of its commands and the first section's file offset. Without an added command, `ncmds` and `sizeofcmds` are unchanged.
4. **The code limit.** _L_ is P's `LC_CODE_SIGNATURE.dataoff` if P was signed, otherwise P's slice length. Q's bytes in [0, L) equal P's, except the header fields named in step 3, the `__LINKEDIT` size fields, and the `LC_CODE_SIGNATURE` command bytes.
5. **The signature's bounds.**
   - If P was signed, Q's `dataoff` equals _L_; otherwise it equals roundUp(_L_, 16), and the bytes in between are zero.
   - `dataoff + datasize` equals the end of `__LINKEDIT`'s file range, which equals the slice length. That is the terminal alignment.
   - The blob at `dataoff` parses as an embedded-signature SuperBlob (`0xfade0cc0`) whose CodeDirectory code limit equals `dataoff`.
6. **The derived sizes.** Q's `__LINKEDIT.filesize` equals `dataoff + datasize − __LINKEDIT.fileoff`, and its `vmsize` equals roundUp(`filesize`, page size). The page size is 0x4000 for arm64 and 0x1000 for x86_64. The size change is therefore derived from the signature, never taken on trust.

**Fixtures**, each signed with an ephemeral identity, and each expected to pass the proof:

- a helper executable;
- a framework binary (Mantle);
- a dylib (`libffmpeg`);
- a universal x86_64 + arm64 binary built in the test.

**Single-fault mutations**, each expected to fail:

- one byte changed in `__TEXT`;
- an extra load command anywhere except the end;
- a `vmsize` that differs from the derived value;
- non-zero bytes before the signature;
- non-zero padding between slices;
- a changed `cpusubtype`;
- a misaligned slice offset.

### 2.5 Fuses

- **Input.** From the verified input, meaning the Electron zip entry for `Electron Framework` after the recorded renames, read and freeze, for each slice:
  - the sentinel `dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX`, which must occur exactly once per slice;
  - the version byte;
  - the length byte;
  - the input vector.
- **Expected vector.** Start from the input vector and apply the builder config: `electronFuses` in `build-desktop-artifact.ts:2880–2884`, with fuse indices taken from @electron/fuses 1.8.0's `FuseV1Options`. Today the config sets only `enableNodeCliInspectArguments: false`, which becomes `0`.
  - Every fuse the config doesn't specify keeps its input byte.
  - A fuse in state `r` (removed) stays `r`.
  - Setting a removed fuse fails.
- **Output.** For each slice:
  - the sentinel, version and length are unchanged;
  - the vector equals the expected vector byte for byte;
  - no other byte of `Electron Framework` changes, except that on the unsigned path the ad hoc re-signature may change the signature region under §2.4.
- **Mutations to kill:** an unspecified fuse flipped; a removed fuse changed; the version byte changed; the length changed; a second sentinel inserted.

### 2.6 The unconditional desktop gate

1. **Producers** (web, server and the desktop packs) write their ledgers, and the nested gates run.
2. **Transport across jobs** (§2.7) is verified at restore.
3. **The branding overwrite** is recorded.
4. **Stage assembly.** The stage's pnpm graph is captured before any cleanup, and the stage gate runs.
5. **electron-builder**, run as a CLI subprocess (`build-desktop-artifact.ts:4383`), does the following in order:
   1. packs the app;
   2. runs the afterPack hook (verify, compile cache, snapshot);
   3. flips the fuses;
   4. on the signed path, runs the sign hook (verify the input, osx-sign, §2.4, identity, notarize, staple, record);
   5. builds the DMG and the ZIP.
6. **The driver gate** runs after the subprocess exits and before `copyDesktopBuildArtifacts` (`:4418`), on **both** paths:
   1. The `.app` members are matched against the ledgers and transform records. §2.4 and §2.5 are re-checked from the afterPack snapshot, so a signed build with no sign-hook record fails.
   2. The signing mode is either `developer-id` (the sign hook's record, plus a re-run of `codesign --verify --strict` and the identity check) or `adhoc`.
   3. The DMG and ZIP members equal the `.app`, plus the wrapper in the DMG.
   4. The driver writes `desktop-mac-arm64.verification.json`, containing:
      - `target`, `commit`, `runId`, `runAttempt` and `policyDigest`;
      - `appTreeSha256` and the member list;
      - `signing`: `{mode, teamId, notarized, stapled}`;
      - `electron`: `{version, zipSha256, evidenceDigest}`;
      - the ledger digests;
      - `artifacts`: `{name, sha256, sha512, size}` for the DMG, the ZIP and both blockmaps;
      - electron-builder's arm64 manifest bytes.

The existing `validateMacPackagedPayload` (`:4415`) stays. It checks the payload's shape and isn't a license check.

### 2.7 Ledgers across release jobs

- **`build_bundle`** (release.yml:605–623). After "Stage web asset manifest", it writes `apps/server/dist.provenance.json`, with the web ledger mounted at `client/`, and `apps/desktop/dist-electron.provenance.json`. Both are added to the `js-bundle` upload paths, and they restore in place.
- **release-desktop.yml** (`:278–291`). After "Restore web asset manifest", `verify-tree` checks both trees against their ledgers before anything else reads them.
- **Branding.** release-desktop.yml's branding step (`:324–330`) and the driver's `applyWebBrandAssets` both record a `brand-overwrite`.
- **Desktop to release job.** The desktop job uploads the record together with the DMG and ZIP, and exports the artifact's ID and digest as job outputs. The release job downloads exactly that artifact ID (§1.2).

### 2.8 Producers in Phase A

| Producer                                                                                          | Source of truth                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rolldown/Vite: web main and worker pipelines, the server pack, and the seven desktop pack entries | From `generateBundle`: `chunk.moduleIds`, `asset.originalFileNames`, and queried module ids; `publicDir` files are recorded as `file`. A single `licenseInventoryPlugin(part)` helper is added to every config, including `worker.plugins`. |
| Runtime assets                                                                                    | Each registry entry's `sourcePath`, bound to a declared component                                                                                                                                                                           |
| Desktop stage pnpm graph                                                                          | `pnpm list --prod --json --depth Infinity` plus the lockfile integrities, captured before cleanup. The stage lockfile is traversed from the stage importer, including optional and workspace edges.                                         |
| Cargo (`resource-monitor`)                                                                        | `cargo metadata --locked --format-version 1 --filter-platform aarch64-apple-darwin`, restricted to normal, non-proc-macro dependencies. Owners are `crate:<name>@<version>`.                                                                |
| Swift (`apple-speech`)                                                                            | First-party source. `otool -L` must list only libraries on the pinned system list.                                                                                                                                                          |
| Electron dist zip                                                                                 | The zip digest, verified against Electron's `SHASUMS256.txt`. Each runtime member matches a zip entry by digest, or a recorded transform. The whole archive is one declared component, and the milestone 1 evidence is bound to its digest. |
| Compile cache                                                                                     | Generated by the afterPack hook (§2.3)                                                                                                                                                                                                      |
| DMG background                                                                                    | Rendered with `sips` from the staged first-party SVG; generated                                                                                                                                                                             |

### 2.9 Ownership

- **npm owner:** the deepest pnpm-reported package root. A file under an unreported `node_modules` segment is unowned.
- **First-party owner:** a workspace root, or the real root of a `file:` or `link:` dependency in the lockfile. That counts for ownership only, never as a branding source.
- **Binaries:** every binary inside an npm package needs an exact declared-components entry (§2.10). The npm license field describes only the JS wrapper.
- **Marker scan:** first-party sources that a producer includes are scanned for third-party license markers.
- **MuPDF:** `mupdf` must be absent from the stage lockfile and from every ledger.

### 2.10 Policy

```ts
type LicenseClass =
  | "permissive"
  | "weak-copyleft"
  | "strong-copyleft-with-exception"
  | "strong-copyleft"
  | "unknown";

type ComponentId = `npm:${string}` | `crate:${string}` | `declared:${string}`;

interface SourcePointer {
  readonly role: "package" | "electron" | "chromium" | "upstream";
  readonly kind: "npm-tarball" | "crate-tarball" | "git-commit" | "release";
  readonly url: string; // exact string, never a pattern
  readonly commit?: string; // 40-hex; required for git-commit and release
  readonly integrity?: string; // npm SRI or Cargo.lock checksum; required for the tarball kinds
}

interface ComplianceRecord {
  // papilot/licenses/compliance/<id>@<version>.json, reviewed and committed
  readonly component: ComponentId;
  readonly version: string; // exact
  readonly chosen: string; // the expression branch this record satisfies, e.g. "LGPL-2.1-only AND MPL-2.0"
  readonly licenses: ReadonlyArray<string>; // every weak-copyleft leaf in `chosen`
  readonly notice: { readonly sha256: string; readonly bytes: number }; // the exact emitted notice text
  readonly sources: ReadonlyArray<SourcePointer>; // one "package" pointer; the Electron aggregate needs "electron" and "chromium"
  readonly form?: "verbatim-package" | "verbatim-asset"; // required for LGPL JS we distribute (D4)
}

type DeclaredComponent =
  // papilot/licenses/declared-components.json: things without npm metadata
  | {
      readonly kind: "single";
      readonly id: string; // e.g. "mantle", "reactiveobjc", "libatomic", "npm:node-pty@1.1.0#pty.node"
      readonly version: string;
      readonly license: string; // SPDX, classified like any other expression
      readonly exception?: string; // required for strong-copyleft-with-exception; must equal the pair's exception
      readonly binding: ReadonlyArray<{
        readonly package?: string; // npm package root, for embeds
        readonly path: string; // exact; wildcard characters are rejected by the schema
        readonly sha256: string;
      }>;
    }
  | {
      readonly kind: "aggregate"; // the Electron runtime
      readonly id: "electron-runtime";
      readonly version: string; // "44.10.1"
      readonly platform: string; // "darwin-arm64"
      readonly archiveSha256: string; // verified against Electron's SHASUMS256.txt
      readonly notices: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
      readonly highestClass: "permissive" | "weak-copyleft";
      readonly evidence: string; // the milestone 1 evidence file, bound to archiveSha256
    };
```

**Classification.**

- **Parsing.** Expressions are parsed strictly, as SPDX 2.3, against SPDX license list v3.28.0, with nested `AND`, `OR` and parentheses.
- **Deprecated ids** (`GPL-2.0`, `GPL-2.0+`, `LGPL-2.1`, `GPL-2.0-with-classpath-exception`, …) are rewritten through a reviewed mapping in `policy.ts` to their canonical form; for example `GPL-2.0` becomes `GPL-2.0-only` and `GPL-2.0+` becomes `GPL-2.0-or-later`. A deprecated id with no mapping is `unknown`. The verdict records both the original and the canonical form.
- **`WITH` expressions** pass only as reviewed license/exception pairs, for example `GPL-3.0-or-later WITH GCC-exception-3.1` or `Apache-2.0 WITH LLVM-exception`. Each pair entry carries its class, and any other pair is `unknown`.

| Class                          | Identifiers (the reviewed lists in `policy.ts`)                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| permissive                     | MIT, MIT-0, BSD-2-Clause, BSD-3-Clause, ISC, Apache-2.0, Zlib, 0BSD, BSL-1.0, CC0-1.0, Unlicense, BlueOak-1.0.0, Python-2.0, X11, …; reviewed permissive pairs such as `Apache-2.0 WITH LLVM-exception` |
| weak-copyleft                  | LGPL-2.0-only/-or-later, LGPL-2.1-only/-or-later, LGPL-3.0-only/-or-later, MPL-2.0, MPL-2.0-no-copyleft-exception, EPL-2.0                                                                              |
| strong-copyleft-with-exception | reviewed pairs such as `GPL-3.0-or-later WITH GCC-exception-3.1`                                                                                                                                        |
| strong-copyleft                | GPL-1.0/2.0/3.0 (-only and -or-later), AGPL-1.0/3.0 (-only and -or-later), SSPL-1.0, EUPL-1.1/1.2, OSL-3.0, RPL-1.1/1.5, Sleepycat                                                                      |
| unknown                        | everything else: `LicenseRef-*`, missing or unparsable expressions, unmapped deprecated ids, unreviewed `WITH` pairs, and identifiers not on a list (Q1)                                                |

**`decide(component, version, expression)`:**

1. **Leaves.**
   - A permissive leaf passes.
   - A weak-copyleft leaf passes only as part of a chosen branch that a compliance record covers (step 4).
   - A strong-copyleft-with-exception pair passes only if a declared component for that exact component and version names the same exception.
   - strong-copyleft and unknown leaves fail.
2. **`OR` evaluates every branch.** It never short-circuits by position.
   - Of the branches that pass, it takes the one with the least restrictive class.
   - Among branches of equal class that carry obligations, it takes the branch the record's `chosen` names; with no record, a weak branch can't pass.
   - So `(GPL-2.0 OR MIT)` and `(MIT OR GPL-2.0)` both resolve to MIT with no record.
3. **`AND` passes only if every operand passes.** Its class is that of its most restrictive operand, and its obligations are the union of its operands'.
4. **Obligations.** Every weak-copyleft leaf in the chosen expression must appear in the record's `licenses`, and the record's `chosen` must equal that expression. A record that covers only some of the obligations fails with `record-mismatch`.
5. **The Electron aggregate** passes only if all of these hold:
   - `highestClass` is permissive or weak-copyleft;
   - the evidence file names the same `archiveSha256`, and **has no unresolved rows**;
   - every `notices` file in the `.app` is byte-identical to the archive's;
   - its compliance record carries both an `electron` and a `chromium` source pointer.
6. **Build-time-only** packages fail everywhere except the lockfile closure.
7. **Verdict reasons:** `strong-copyleft`, `unknown`, `weak-without-record`, `record-mismatch`, `exception-undeclared`, `lgpl-not-verbatim`, `aggregate-evidence`, `binding-mismatch`, `parse-error`.

**The declared-components file** holds only things that have no npm metadata:

- in Phase A: the Electron runtime aggregate; Mantle and ReactiveObjC, bound to their framework paths and digests; and every binary embedded in an npm package, declared exactly by package, version, path and digest. That last group covers `node-pty`, the darwin-arm64 fff package, the `@transcribe-cpp` dylibs, `@cursor/sdk` for darwin-arm64, the keyring and Clerk natives, and `@embedpdf/pdfium`'s WASM.
- in later phases: libatomic, the Node runtime, and native embeds on other platforms.

There are no wildcards. A binary in a package root without an exact declaration fails with `binding-mismatch`. Every declared license still goes through `decide()`.

### 2.11 Weak-copyleft compliance

- **Notice.** The `notice` digest equals the exact text the notice generator emits, after its `.trim()` (main `third-party-licenses.ts:868`), in every notice representation of the target, with exactly one entry per component and version.
- **Source pointers.** Each must be exact for the version, and its form is checked:
  - `npm-tarball`: the canonical registry URL for that exact version; its SRI matches the lockfile; and the tarball contains the source form. Minified-only tarballs need `git-commit` instead.
  - `crate-tarball`: `https://crates.io/api/v1/crates/<name>/<version>/download`, with the `Cargo.lock` checksum.
  - `git-commit`: a repository URL plus a 40-hex commit.
  - `release`: an upstream tag plus the commit it pointed to when it was pinned.
- **LGPL JS that we distribute.** heic-to and lamejs today, and any other LGPL npm component, need the D4 contract from revision 2's §1.8:
  - the tarball is acquired and verified against the SRI;
  - every shipped file is pinned;
  - it owns no module inside any chunk;
  - it is loaded at runtime as a separate, replaceable file;
  - the loading tests stay.

  Without it, the component fails with `lgpl-not-verbatim`.

- **MPL-2.0 and EPL-2.0**, including in crates, may be bundled; the notice and the source pointer are the obligations.
- **The Electron runtime.**
  - The notices are `LICENSE.electron.txt` and `LICENSES.chromium.html`, unmodified.
  - The `electron` source pointer is the `electron/electron` tag `v44.10.1` with its commit.
  - The `chromium` source pointer is the Chromium tag Electron pins at that commit, with its commit.

### 2.12 Notices

Every component in a target's ledgers needs an entry in that target's notice manifest(s); a superset is allowed. For the desktop target, that means:

- Electron's two unmodified files;
- Mantle and ReactiveObjC, using the upstream `LICENSE` text at their pinned commits;
- the `resource-monitor` crates;
- the components embedded in npm-package binaries.

### 2.13 Tests

**(a) Unit checks.** Each fixture plants exactly one fault, and each check has a named mutation it must kill.

| Check                            | Single-fault fixtures                                                                                                                                                                                                                                                                                                                                                                    | Mutation to kill                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| SPDX order and nesting           | `(GPL-2.0 OR MIT)` and `(MIT OR GPL-2.0)` each pass as MIT with no record. `(MIT OR (LGPL-2.1-only AND BSD-3-Clause))` resolves to MIT. `((MPL-2.0 OR GPL-3.0-only) AND Apache-2.0)` needs an MPL record. `LGPL-2.1-only AND MPL-2.0` fails when the record lists only one of them, and passes when it lists both.                                                                       | `or-first-operand`, `or-short-circuit`, `obligation-first-leaf-only`               |
| Deprecated ids and `WITH`        | `GPL-2.0` alone fails (strong). `LGPL-2.1` maps to LGPL-2.1-only and needs a record. An unmapped deprecated id is unknown. `Apache-2.0 WITH LLVM-exception` passes as a reviewed pair. `MIT WITH LLVM-exception` (unreviewed) is unknown. `GPL-3.0-or-later WITH GCC-exception-3.1` passes when declared, fails when undeclared, and fails when the declaration names another exception. | `deprecated-as-permissive`, `with-any-pair`, `exception-without-declaration`       |
| Classes and records              | `GPL-3.0-only`, `AGPL-3.0-only` and `SSPL-1.0` each fail; `OFL-1.1` and `LicenseRef-x` are unknown. Each of these fails: `MPL-2.0` without a record; a record for another version; a notice digest that differs from the emitted text; a source URL that isn't version-exact. `LGPL-3.0-only` without a D4 pin fails. An MPL-2.0 crate with a `crate-tarball` record passes.             | `weak-without-record`, `record-any-version`                                        |
| Declarations                     | A binding containing a glob is rejected by the schema. A binary digest mismatch fails, and so does an undeclared binary in a package root. An Electron aggregate with only one source pointer fails. So does evidence with an unresolved row, evidence bound to another digest, or a `LICENSES.chromium.html` changed by one byte.                                                       | `binding-glob`, `aggregate-skip-evidence`, `notice-by-name`                        |
| Mach-O (§2.4)                    | The four fixtures and seven mutations                                                                                                                                                                                                                                                                                                                                                    | `strip-and-compare`, `vmsize-any`, `ignore-fat-padding`                            |
| Fuses (§2.5)                     | The five mutations                                                                                                                                                                                                                                                                                                                                                                       | `fuse-any-byte`, `fuse-ignore-unspecified`                                         |
| Ledger and readers               | An unclaimed member; a claimed file replaced; a whole part omitted; conflicting or empty owners; an escaping symlink; an unknown virtual id; a stale ledger. zip: an escaping symlink, a `..` entry, a duplicate. asar: an `unpacked` flag with no file, an integrity mismatch. dmg: an extra top-level file                                                                             | `skip-unclaimed`, `trust-path-only`, `missing-part-as-empty`, `asar-skip-unpacked` |
| Transforms                       | codesign changing `Info.plist` (no staged `ElectronTeamID`); a staged `ElectronTeamID` different from the identity's; a branding source under a `file:` root or reached by a symlink out of the branding roots; the manifest restore missing                                                                                                                                             | `unchecked-transform`, `branding-any-source`                                       |
| Update metadata (§1.3)           | A manifest naming an x64 file; a wrong `version`; a filename for the wrong channel; a preview release with a manifest; a blockmap from another archive; a blockmap with one tampered chunk checksum                                                                                                                                                                                      | `manifest-trust-builder`, `blockmap-by-name`                                       |
| Publish check and promotion gate | A file with no record; a digest mismatch; an unsigned record; a record from another commit or run; a policy digest mismatch; a CLI archive in the list. **A retry where one remote ZIP is stale** (a different digest, same name and size) **fails before promotion.** An extra remote asset fails, and so does a missing one.                                                           | `publish-by-name`, `promote-without-remote-check`, `remote-names-only`             |

**(b) Real-entry fault runs.** Each run applies one fault patch in a scratch worktree and runs the real entry point. The desktop rows run on a macOS runner.

| Entry                                                                                                                                           | Fault                                                                                                                                                                                                                                                                  | Expected reason                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Driver, unsigned                                                                                                                                | The afterPack hook rewrites one `app.asar` member with `@electron/asar`, without recording it                                                                                                                                                                          | `digest-mismatch`, and the ASAR integrity check also fails                            |
| Driver, signed with an ephemeral self-signed identity in a temporary keychain (the policy identity for this test is that certificate's SHA-256) | The sign hook replaces a helper app's Mach-O with a different Mach-O, then signs                                                                                                                                                                                       | `signature-only`                                                                      |
| Driver, unsigned                                                                                                                                | A branding override whose source lies in a local `file:` dependency                                                                                                                                                                                                    | `branding-source`                                                                     |
| Driver, unsigned                                                                                                                                | An undeclared binary in `extraResources`                                                                                                                                                                                                                               | `unclaimed-file`                                                                      |
| Driver, unsigned                                                                                                                                | `server-runtime-deps` missing                                                                                                                                                                                                                                          | `missing-part`                                                                        |
| Driver, unsigned                                                                                                                                | An Electron zip whose digest doesn't match `SHASUMS256.txt`                                                                                                                                                                                                            | `electron-dist`                                                                       |
| Driver, unsigned                                                                                                                                | `LICENSES.chromium.html` removed by the afterPack hook                                                                                                                                                                                                                 | `missing-member`                                                                      |
| Driver, unsigned                                                                                                                                | `electronFuses` config changed with no matching expected vector (an unspecified fuse flipped)                                                                                                                                                                          | `fuse-vector`                                                                         |
| Web build                                                                                                                                       | Each in its own run: a GPL-3.0 dependency imported from main, worker-only, or through `new URL`; an MPL-2.0 dependency with no record; a GPL `.wasm` in `public/`; an overwrite after the ledger was written; heic stubbed, its notice truncated, or the asset bundled | `strong-copyleft`, `weak-without-record`, `digest-mismatch`, or the named LGPL reason |
| Server build                                                                                                                                    | The web dist missing                                                                                                                                                                                                                                                   | `missing-part`                                                                        |
| Release job (Linux, with a fake release API)                                                                                                    | A stale remote ZIP left by an earlier attempt; an x64 DMG; an unsigned record                                                                                                                                                                                          | `remote-mismatch`, `ungated-target`, `unsigned`                                       |

Notarization isn't exercised in fault runs, because it needs Apple credentials. The publish check refuses records that aren't notarized and stapled, and the first real signed release run is part of acceptance.

## 3. Milestone 1: Electron runtime evidence (implementation deliverable)

M1 is delivered and reported to the coordinating agent during implementation. **Unresolved rows block the desktop release, not the design:** the aggregate's `decide()` fails while the evidence file has any unresolved row.

### 3.1 Deliverables

1. **The declared-component record:** version 44.10.1 and platform darwin-arm64; the archive digest, verified against `SHASUMS256.txt`; both notice files; and the `electron` and `chromium` source pointers.
2. **The candidate table** (§3.3): one row per strong-copyleft candidate or mixed-license resource, each resolved with affirmative pinned evidence.
3. **Mantle and ReactiveObjC.**
   - Identify the upstream sources that Squirrel.Mac vendors: `Mantle/Mantle` and `ReactiveCocoa/ReactiveObjC`.
   - Pin the exact commits that Electron's Squirrel.Mac dependency uses at the v44.10.1 commit.
   - Check each `LICENSE` text at those commits, and bind both frameworks by path and digest.
   - Their bundle metadata names `com.electron.mantle` 1.0 and `com.electron.reactive` 3.1.0. The Squirrel credits entry (MIT) mentions neither.

### 3.2 Evidence rules

- **Pinned sources only.** Evidence is cited as `repo@commit:path#Lstart-Lend`, fetched read-only from `electron/electron` at the v44.10.1 commit and from Chromium at the commit Electron pins.
- **What counts as affirmative evidence:**
  - **GN targets and configs:** the source lists and the conditions that include or exclude a target or file for `target_os = "mac"` and `target_cpu = "arm64"`;
  - **`args.gn`:** Electron's `build/args/release.gn` and the files it imports, plus the Chromium defaults they don't override;
  - **resource inputs:** the GN `bundle_data`, `repack` and grit inputs that put a file into the app.
- **What doesn't count:** Breakpad `FILE` records and string hits in `.pak` files can support a reading, but never resolve a row on their own.
- **Mixed-license resources** are judged per shipped resource. For example, `icudtl.dat` is judged by the data inputs it is built from, each with a license that policy allows; where a resource offers a choice of license, the row records the policy-allowed option taken.
- **Row status:**
  - `allowed`: shipped, with the license chosen;
  - `not-shipped`: not compiled or packaged, with evidence;
  - `unresolved`, which blocks the desktop release.

### 3.3 Candidate table (to be filled in M1)

The rows come from the whitespace-normalized scan of `LICENSES.chromium.html` (48 strong-copyleft candidates), plus the items the review named.

| #   | Candidate                                                                                                     | Shipped artifact                                    | Question                                                   | Evidence to pin                                                                                                                                                                                                       | Status     |
| --- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1   | FFmpeg GPL-only sources: `libavfilter/vf_eq.c`, `vf_delogo.c`, and every file FFmpeg's `LICENSE.md` marks GPL | `libffmpeg.dylib`                                   | Are any compiled?                                          | `third_party/ffmpeg/ffmpeg_generated.gni`, for the `ffmpeg_branding` Electron sets and for mac/arm64; `chromium/config/<branding>/mac/arm64/config.h` (`CONFIG_GPL`); the branding setting in Electron's `build/args` | unresolved |
| 2   | ICU build scripts (GPL text in ICU's licence)                                                                 | none expected                                       | Compiled or packaged?                                      | `third_party/icu/BUILD.gn` sources and inputs                                                                                                                                                                         | unresolved |
| 3   | `icudtl.dat` (mixed: Unicode, CLDR, dictionaries)                                                             | `Electron Framework.framework/Resources/icudtl.dat` | Which data inputs, with which licenses?                    | The data file's build inputs and filters at the Chromium commit; the matching sections of ICU's `LICENSE`                                                                                                             | unresolved |
| 4   | libusbx (LGPL-2.1)                                                                                            | unknown                                             | Compiled? Allowed either way                               | GN dependencies under `is_mac`                                                                                                                                                                                        | unresolved |
| 5   | hunspell dictionaries, hyphenation patterns (mixed)                                                           | unknown                                             | Shipped as resources?                                      | Electron's `BUILD.gn` `bundle_data` and pak inputs                                                                                                                                                                    | unresolved |
| 6   | EasyList (GPL-3.0 or CC BY-SA 3.0)                                                                            | unknown                                             | Shipped?                                                   | Resource inputs (the subresource-filter ruleset)                                                                                                                                                                      | unresolved |
| 7   | WebKit/Blink (BSD plus LGPL-2)                                                                                | `Electron Framework`                                | Is any GPL-only file compiled?                             | `third_party/blink/LICENSE_FOR_ABOUT_CREDITS`; GN sources                                                                                                                                                             | unresolved |
| 8   | Node.js (GPL text in its licence)                                                                             | `Electron Framework`                                | Which notice carries the GPL text, and is that code built? | The GN target sources for Electron's Node at the Electron commit                                                                                                                                                      | unresolved |
| 9   | JSZip (MIT or GPL-3.0)                                                                                        | unknown                                             | Shipped? If so, MIT                                        | Resource inputs                                                                                                                                                                                                       | unresolved |
| 10  | url_parse (MPL-1.1, GPL-2.0 or LGPL-2.1)                                                                      | `Electron Framework`                                | LGPL-2.1 chosen                                            | GN sources (`//url`)                                                                                                                                                                                                  | unresolved |
| 11  | Android-only entries (26)                                                                                     | none expected                                       | Compiled for mac?                                          | GN conditions (`is_android`) on every dependent target, under the pinned args                                                                                                                                         | unresolved |
| 12  | Windows-only entries (3)                                                                                      | none expected                                       | Compiled for mac?                                          | GN conditions (`is_win`)                                                                                                                                                                                              | unresolved |
| 13  | Linux- and ChromeOS-only entries (9, ScreenAI included)                                                       | none expected                                       | Compiled or packaged for mac?                              | GN conditions; ScreenAI's download path                                                                                                                                                                               | unresolved |
| 14  | Mantle, ReactiveObjC                                                                                          | their frameworks                                    | Upstream commit and license text                           | Squirrel.Mac's pinned submodules at the Electron commit                                                                                                                                                               | unresolved |

The MPL-2.0 entries (AXE-CORE, Eigen, the `symphonia` crates) are weak copyleft and need no rows.

## 4. Engine

### 4.1 Reading order (E1, closed)

This section is unchanged from revision 3:

- revision 2's definitions, plus the third-sustained-column rule;
- worked examples A–D, with their results unchanged;
- E, the 240/150/45 pt fixture with 16 pt gutters, and its mirror E′, both `single` with 12 lines;
- the documented negative control;
- revision 2's API, sweep and metamorphic properties;
- the mutations to kill: `width-ratio-25pct` and `no-third-column-check`.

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
- The engine runs in the caller's thread.

**Design.**

```ts
interface InspectJob {
  readonly deadlineAt: number; // performance.now() in the job's thread: monotonic
  readonly maxWorkSteps: number;
  readonly maxDecodedBytes: number;
  readonly maxCacheBytes: number;
}

type JobOutcome =
  | { readonly ok: true; readonly result: CompareResult } // per-page fail-closed results live inside
  | {
      readonly ok: false;
      readonly reason: "cancelled" | "deadline-exceeded" | "worker-exit" | "budget-exceeded";
    };
```

- **One job guard.** A single job guard is threaded through:
  - the xref parse and the eager page-tree validation at open;
  - the tokenizer, which ticks once per 256 bytes;
  - every filter stage;
  - CMap parsing.

  The deadline and the budget are checked at the existing cadence in all of these loops. Each xref entry and each page-tree node is charged to the job's steps and bytes; `maxObjects` is derived from the file length; and exceeding either limit fails the whole document before any page result. The per-page logical budgets from revision 2 stay, and they still produce per-page fail-closed results _inside_ a successful job.

- **Inflate.** `inflateSync` is one native call. Its output is capped with `maxOutputLength = min(remaining page bytes, remaining job bytes, 16 MiB)`, and the budget and deadline are checked before and after each call.
  - **That cap bounds the work, not the wall clock.** Nothing interrupts the native call itself, and `worker.terminate()` takes effect only once it returns.
  - So the job's wall-clock guarantee comes from the parent alone: the parent settles at the deadline without waiting for the worker. The worker thread may keep running for the rest of one capped call before it exits.
- **Worker.** A compare or render job runs in a dedicated `worker_threads` Worker started by `runCompareJob(input, {signal, timeoutMs})`. Each job gets a fresh worker; PDFium's WASM state lives in the worker, so termination discards it.

**Settlement.** A job settles exactly once. Each parent event handler first checks `settled`, and if the job hasn't settled yet, it determines the outcome in this precedence order:

1. if `signal.aborted`, the outcome is `cancelled`;
2. else if `performance.now() >= deadlineAt` (in the parent's clock), the outcome is `deadline-exceeded`;
3. else if the event is the worker's `result` message, the outcome is `ok`, or the worker's own `budget-exceeded` or `deadline-exceeded`;
4. else, for a worker `exit` or `error`, the outcome is `worker-exit`.

After settling, the parent calls `worker.terminate()` if the worker is still alive. **Every later message, error or exit is discarded.**

So a result that arrives in the same turn as an abort, or after the deadline but before the timer callback runs, yields `cancelled` or `deadline-exceeded`, never `ok`.

**One deadline outcome.** A job deadline that expires yields `{ok: false, reason: "deadline-exceeded"}`, with no page results, whichever path detects it:

- the worker's cooperative check posts `{type: "deadline"}`;
- or the parent's timer fires.

**Tests:**

1. **Aggregate exhaustion:** later pages fail closed, and earlier results are unchanged.
2. **Cold vs warm order:** pages processed 0..n and n..0 give identical results.
3. **No cached budget failures.**
4. **Cache cap:** eviction under the byte cap doesn't change results.
5. **Injected clock:** the clock passes the deadline after the first check. This kills `clock-first-tick-only`.
6. **Precedence**, with a fake worker that injects events deterministically:
   - a result and an abort in the same turn give `cancelled`;
   - a result after the deadline but before the timer gives `deadline-exceeded`;
   - an exit after settlement is ignored;
   - a late result after cancellation is ignored;
   - a worker crash gives `worker-exit`.
7. **Abort after a real parser checkpoint.** Test builds expose a checkpoint hook in the job guard: the worker posts `checkpoint` messages from inside the xref and tokenizer loops of a slow, valid fixture (about 200k tiny objects in object streams). The test waits for the 50th checkpoint and aborts. Then:
   - the promise settles as `cancelled`;
   - no result is delivered;
   - the worker's `exit` event fires;
   - the next job on the same runner succeeds.
8. **Real deadline on both paths:**
   - parent timer: `timeoutMs` set below the cooperative check's reach;
   - cooperative: a short job deadline with a long parent timeout.

   Both give `deadline-exceeded` with no partial result.

9. **Caps at open:**
   - an xref `/Size` of 10^8 in a small file fails closed without allocating;
   - a page tree with 10^6 leaves is charged and fails on budget.
10. **Fuzz** termination.

### 4.4 Probe (E4)

The design is revision 2's §3.4. Phase A covers two modes:

- **source**;
- **the packaged Electron `.app`**, with the bytes actually loaded hashed and compared with the ledger.

The parent still converts a timeout, a crash, or malformed output into `ok: false`.

## 5. Desktop staged install (pnpm)

**Status: reproduced at the stage level.** pnpm 12.26.0, run in a stage with no lockfile, fails with exactly `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE`. The mechanism:

- `build-desktop-artifact.ts` copies the root `packageManager` into the stage manifest, but no lockfile;
- it then runs `vp install --prod` (`STAGE_INSTALL_ARGS`, `:986`);
- under frozen mode, pnpm's env installer rejects `packageManagerDependencies`.

The CLI archive stage has the same pattern (`build-cli-archive.ts:182`).

**Full-driver results are pending.** Run the same command on both trees, from a clean checkout, with no other pnpm process running:

```sh
pnpm_config_frozen_lockfile=true pnpm_config_offline=true \
  node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --keep-stage --verbose
```

| Tree   | Commit       | Stage-level reproduction                                      | Full driver |
| ------ | ------------ | ------------------------------------------------------------- | ----------- |
| main   | `aff49c9054` | Same mechanism (stage inputs identical)                       | Pending     |
| branch | `5cb00cd755` | Reproduced: `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` | Pending     |

For each tree, record:

- the pnpm and vp versions;
- the exit status;
- the first `ERR_PNPM_*` code;
- the stage's `packageManager`;
- whether the stage contains a lockfile.

**Branch acceptance:** the unconditional gate produces a verified `desktop-mac-arm64.verification.json` from a clean staged install.

**Issue draft**, to be filed as a separate packaging issue:

> **Desktop staged production install fails under frozen-lockfile mode**
>
> The stage gets `packageManager` but no lockfile, so pnpm 12.26.0 raises `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` whenever frozen mode reaches the stage install. This is reproduced at the stage level; full-driver runs on main and on the branch are pending. The CLI archive stage shares the pattern.
>
> Proposed fix: derive a frozen stage lockfile from the reviewed root resolution, either from a committed stage importer deployed with `pnpm deploy --prod` or by projecting the root lockfile's subgraph. Then install with `--frozen-lockfile --offline`. Don't use `--no-frozen-lockfile`.
>
> Acceptance: a clean macOS arm64 staged install, frozen and offline, on both trees.

## 6. Later phases (release-blocked until gated)

These targets stay in the product, but the publish check rejects them. The class-based policy, the compliance records and the promotion gate (§1.2, §2.10–2.11) apply to all of them.

- **SEA executable.**
  - The gate covers the bootstrap graph plus the actual embedded asset map.
  - **Embedded key-set verification:** the SEA blob (`NODE_SEA_BLOB`) is read back out of the built executable, and its keys and bytes are compared with the recorded `cliAssets` map.
  - **Positive control:** a `.txt` file in `cliAssetDir` isn't embedded, so it must pass. An extra `.mjs` _is_ embedded, so it must fail without a binding.
  - **Node byte provenance.** The downloaded Node distribution archive is verified against nodejs.org's `SHASUMS256.txt` for `engines.node` and the platform. The executable extracted from it is then bound by its archive entry and digest. The Node runtime becomes a declared component with its notice.
- **Standalone CLI archive and npm launcher.**
  - Members are checked after signing.
  - The stage graph is captured before the cleanup at `build-cli-archive.ts:218`.
  - The `resource-monitor/` directory gets a Cargo ledger.
  - **libatomic** is declared as `GPL-3.0-or-later WITH GCC-exception-3.1`, with byte provenance: the `.deb`'s digest is checked against the Ubuntu archive index, and the extracted file against the package's `md5sums`.
  - `SHA256SUMS` is covered.
  - The npm launcher publishes only once the archives it fetches are gated.
- **Windows.**
  - The NSIS installer wrapper;
  - the `server.asar` sidecar;
  - the `jsign` transform, with a PE-aware proof that only the Authenticode signature changed;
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
  - Its own Electron declared component and evidence.
  - It's built on arm64 runners, so the compile cache is skipped, and the required-part rule for `compile-cache` has to account for that.
  - The update manifest merges back to two architectures, with both verified.
- **Mobile native**, in both embedded and dev-client profiles, including the **Nitro TestFlight upload** (`mobile-nitro-cd.yml:260`).
  - The Metro guard runs at both resolution and serialization, with a success-only cache scoped per build and policy.
  - WebView producer sidecars.
  - The resolved Gradle classpath, including **AAR embedded components**: `jni/**/*.so`, `classes.jar` and `libs/*.jar` inside each AAR, declared exactly.
  - CocoaPods, including **vendored binaries resolved through podspec inputs** (`vendored_frameworks`, `vendored_libraries` and `source_files`, via `pod ipc spec`).
  - First-party vendored inputs, such as `t3-highlights/Vendor` and `ghostty-vt.xcframework`.
  - The lockfile closure of the mobile importer.
  - **Receipts per OS:** the Gradle task's receipt on Android and the Xcode phase's receipt on iOS, each tied to the build ID and the policy digest.
  - Forced rebundling.
  - Mobile notices that include native components (R8.5c).
  - **LGPL absence**, which follows from the D4 rule: importing heic-to or lamejs fails with `lgpl-not-verbatim`.
- **Mobile OTA (EAS Update)**, including production and both PR-preview workflows (`mobile-eas-preview.yml`, `mobile-eas-preview-fork.yml`): a Metro guard receipt from the export, plus a publish check on the exact digests of the update bundle.
- **Hosted web.** Either build with `vercel build` and deploy with `vercel deploy --prebuilt` from the verified web dist, or keep it blocked (Q5).
- **Installer wrappers beyond DMG.**

## 7. Findings map

**Review of revision 3:**

| Item                                | Where                                                            |
| ----------------------------------- | ---------------------------------------------------------------- |
| 1 Promotion gate                    | §1.2; stale remote ZIP retry tests in §2.13 (a) and (b)          |
| 2 Electron M1 evidence              | §3 (evidence rules, candidate table, implementation deliverable) |
| 3 Mach-O proof and `ElectronTeamID` | §2.4, §2.3                                                       |
| 4 Update metadata                   | §1.2, §1.3                                                       |
| 5 SPDX contract and schema          | §2.10, §2.11, §2.13 (a)                                          |
| 6 Fuses                             | §2.5                                                             |
| 7 Deadline                          | §4.3                                                             |
| 8 Later-phase inventory             | §1.2, §6                                                         |
| 9 pnpm                              | §5                                                               |

**Earlier reviews.**

- The revision 2 review items (S1–S6) are addressed in §1–§5. The S4 policy decision is recorded at the top.
- Revision 2's findings map (`ecceb78222`, §2) holds, with its dispositions closed as D10. **R6 ("exactly four entries") is superseded** by the class-based policy.
- **Phase A rows:**
  - R1.1–R1.7;
  - R4.5 and R4.7;
  - R5.5a–h (R5.5b for the desktop stage), R5.6, R5.7;
  - R7.1 (web, server and desktop), R7.2's budget part, R7.5–R7.7;
  - R8.1a–e (desktop stage), R8.2b, R8.3's budget part, R8.6, R8.7;
  - R9.2a, R9.3, R9.4a–b, R9.5–R9.9;
  - R10.2, R10.4, R10.5, R10.6a, R10.7a–c, R10.8;
  - R11: truncated notices, short right column, `/Count`, desktop pnpm;
  - D1 (web, server and desktop), D3, D4, D5 (desktop stage and Electron), D7, D8, D9, D12.
- **Later phases:**
  - mobile: R8.5a–c, R9.1a–c, R9.2c, R10.3, R10.6b, R11 Direction 1–5, D2, D6;
  - SEA and CLI: R5.5b for the CLI stage, the CLI parts of R8.1, the SEA and CLI parts of D1, D5's CLI stage and libatomic, the `.txt` control;
  - Windows and Linux: their parts of D1.

## 8. Open questions

None of these blocks the design. Each is settled before the code that depends on it.

| #   | Question                                                                                                                                                                                                                     | Recommendation                                                                                                                                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | How should licenses outside the reviewed lists be classified when they come up? Candidates: OFL-1.1 (likely, for bundled web fonts), MPL-1.1, CDDL-1.0/1.1, EPL-1.0, CC-BY-SA. Until classified they are `unknown` and fail. | **Classify OFL-1.1, MPL-1.1, CDDL and EPL-1.0 as weak copyleft**, with the same obligations; **leave CC-BY-SA `unknown`**. Maintainer decision, needed before M2's web target.                                                         |
| Q2  | LGPL code statically linked into a native binary other than the Electron runtime: is it allowed?                                                                                                                             | **Allow it only as a separate dynamic library** recorded in its declaration; fail static embeds. Maintainer decision.                                                                                                                  |
| Q3  | Releasing only gated targets needs a workflow other than the inherited `release.yml`.                                                                                                                                        | **Add a Papilot release workflow** that calls `release-desktop.yml` for macOS arm64 only and runs the publish check, the draft upload and the promotion gate. Leave upstream's `release.yml` untouched. The maintainer decides timing. |
| Q4  | How should the frozen stage lockfile be derived?                                                                                                                                                                             | **Spike (a):** a committed stage importer deployed with `pnpm deploy --prod`. **Fallback (b):** a projection of the root lockfile.                                                                                                     |
| Q5  | Hosted web: gate it in Phase A with `vercel deploy --prebuilt`, or leave it blocked?                                                                                                                                         | **Leave it blocked in Phase A.**                                                                                                                                                                                                       |
| Q6  | Which Developer ID Team ID does `policy.release.teamId` pin, and which notarization credentials does the release use?                                                                                                        | **Confirm both.**                                                                                                                                                                                                                      |

## 9. Milestones and acceptance (Phase A)

**Order:**

1. **M1** (§3): the Electron runtime evidence, reported to the coordinating agent. Unresolved rows block the desktop release only.
2. **M2:** the verifier (readers and ledger matching), the class-based policy with compliance records, the Rolldown producer, the web target end to end, and the publish check. Line counts and seam sizes are measured here.
3. **M3:** the server tree, and ledger transport across jobs.
4. **M4:** macOS arm64 desktop:
   - stage capture, which needs §5 fixed;
   - the afterPack and sign hooks, the Mach-O proof and the fuse vector;
   - the driver gate;
   - the update manifest;
   - the promotion gate.
5. **E:** the engine work in §4, in parallel with M2–M4.
6. **During implementation:** `docs/papilot/development.md` is updated to the class-based policy.

**Acceptance:**

1. M1's table has no unresolved rows, and every row cites pinned evidence. The declared-components file and the compliance records exist and are reviewed.
2. Desktop end to end:
   - a clean macOS arm64 build through the real driver produces a verified record on the unsigned path;
   - a release-CI run produces a signed, notarized and stapled record;
   - the release reaches promotion only with exactly the channel's expected assets on the draft, and the stale-asset retry test fails as designed.
3. Every fault run in §2.13 (b) fails with its reason.
4. The unit checks kill every named mutation.
5. Engine:
   - the A–E′, F-RO and F-PT tests are green;
   - the E3 tests are green, including precedence, the parser-checkpoint abort and both deadline paths;
   - the 292 existing tests stay green;
   - the compare/render median of about 205 ms is reported, not gated.

## Appendix A: Verified facts

Revision 2's and revision 3's facts still hold. Revision 3's facts were:

- the app-builder-lib 26.16.1 signing, fuse and license-file order;
- the @electron/fuses 1.8.0 wire format;
- the driver lines;
- the afterPack hook;
- the release workflow lines;
- the contents of the Electron 44.10.1 darwin-arm64 zip.

Added for revision 4:

- **`release.yml` publication.**
  - "Publish release" and "Publish first release" use `softprops/action-gh-release` with a `files` glob list and `draft: is_prerelease` (`:990–1026`), so stable releases publish in one step.
  - "Publish prerelease" promotes with `gh release edit "$RELEASE_TAG" --draft=false` (`:1028–1034`).
- **`merge-release-update-manifests.ts`** throws when a channel lacks either the arm64 or the x64 manifest (`:21–39`).
- **@electron/osx-sign 2.7.0's** `preAutoEntitlements` uses `ElectronTeamID` from `Info.plist` when present. Otherwise it takes the value from the provisioning profile, or parses it from the identity name, and writes it back (`dist/util-entitlements.js:50–75`).
- **Other publication workflows:**
  - `mobile-nitro-cd.yml:260` runs "Export and upload to TestFlight";
  - `mobile-eas-preview.yml:128` and `:248` run `eas update` for PR branches;
  - `mobile-eas-preview-fork.yml:279` does the same under `pull_request_target`;
  - `mobile-eas-production.yml:295` runs the production update.
- **The strong-copyleft candidate scan** (whitespace-normalized, with LGPL references and MPL-2.0's Secondary License boilerplate removed) finds 48 entries in the cached archive's `LICENSES.chromium.html`. Per §3.2, that scan isn't evidence.
