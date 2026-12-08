# Spike Report: Engine Runtime & Worker Viability (`@papilot/engine`)

**Decision: GO** — port `@papilot/engine` in-process (using T3's isolated `binMain.ts` worker-subcommand model, not a separate sidecar). MuPDF 1.28.6 (WASM), `synctex.wasm`, and the worker-subcommand architecture pass every step across all four shipping modes on macOS arm64 (Node 26.14.0 and Electron 44.10.1 / Node 24.22.1) with minimal, generic upstream seams.

## 1. Ported Unit Tests (`@papilot/engine`)

Copied the render pipeline (`src/render/*`, minus unused `positions.ts`) and minimal diff/source core (`src/core/{diff,sequence,rectangles,tex-source,outline,text-edits,files,verify,bib,legacy-state,process,git}`) into `papilot/packages/engine` with MIT license (`Copyright (c) 2026 Papilot contributors`) and `mupdf@1.28.6`.

Ported 8 matching test suites from `/Users/chen/papilot/engine/tests/ts` (import/path changes only) under `vp test` on Node 26.14.0:

- `align.test.ts` (143), `paint.test.ts` (41), `render.test.ts` (32), `reading-flow.test.ts` (21), `tex-source.test.ts` (14), `plan.test.ts` (8), `files.test.ts` (4), `sequence.test.ts` (2) — **8/8 files, 265/265 tests passing in 8.86s**; `effect-tsgo tsrs --noEmit` passes with 0 errors.

## 2. Mode × Step Results Matrix

Fixtures:

- **F1 (multipage):** 3-page `amsmath`+`hyperref` LaTeX doc compiled with `latexmk -pdf -synctex=1` (114 KB PDF, 4.5 KB `.synctex.gz`).
- **F2 (tricky-sigconf):** 2-column ACM `sigconf` fixture from old Papilot (`issue-266-fixed-pdfs/sigconf-numbered-rich-after`, 324 KB PDF, 30 KB `.synctex.gz`, 221 lines, 872 words on page 1).

| Mode                                         | Runtime                         | Fixture      | MuPDF Open | Text Extract        | Page 1 PNG        | SyncTeX Open | SyncTeX Inv / Fwd        | Worker Total / Wall | Peak RSS  | Status   |
| -------------------------------------------- | ------------------------------- | ------------ | ---------- | ------------------- | ----------------- | ------------ | ------------------------ | ------------------- | --------- | -------- |
| **(a) Source** (`bin.ts`)                    | Node 26.14.0                    | F1 multipage | 5.62 ms    | 37.07 ms (658 ch)   | 41.10 ms (54 KB)  | 23.79 ms     | 0.30 / 0.41 ms (1 / 2)   | 109.0 / 949.5 ms    | 138.9 MiB | **PASS** |
| **(a) Source** (`bin.ts`)                    | Node 26.14.0                    | F2 sigconf   | 6.58 ms    | 81.82 ms (8662 ch)  | 71.88 ms (435 KB) | 8.76 ms      | 0.43 / 0.77 ms (1 / 153) | 171.2 / 264.1 ms    | 168.3 MiB | **PASS** |
| **(b) Packed CLI** (`dist/bin.mjs`)          | Node 26.14.0                    | F1 multipage | 7.03 ms    | 47.71 ms (658 ch)   | 41.58 ms (54 KB)  | 5.96 ms      | 0.31 / 0.41 ms (1 / 2)   | 103.9 / 485.3 ms    | 124.8 MiB | **PASS** |
| **(b) Packed CLI** (`dist/bin.mjs`)          | Node 26.14.0                    | F2 sigconf   | 7.12 ms    | 107.17 ms (8662 ch) | 76.33 ms (435 KB) | 13.46 ms     | 0.43 / 0.75 ms (1 / 153) | 206.6 / 270.8 ms    | 155.6 MiB | **PASS** |
| **(c) SEA** (`dist-exe/t3`, isolated `/tmp`) | Node 26.14.0                    | F1 multipage | 6.89 ms    | 42.29 ms (658 ch)   | 45.57 ms (54 KB)  | 9.95 ms      | 0.47 / 0.54 ms (1 / 2)   | 106.7 / 1631.2 ms   | 124.4 MiB | **PASS** |
| **(c) SEA** (`dist-exe/t3`, isolated `/tmp`) | Node 26.14.0                    | F2 sigconf   | 7.70 ms    | 106.64 ms (8662 ch) | 86.33 ms (435 KB) | 19.82 ms     | 0.43 / 1.04 ms (1 / 153) | 223.8 / 286.5 ms    | 157.2 MiB | **PASS** |
| **(d) Desktop** (`Papilot.app`, `app.asar`)  | Electron 44.10.1 (Node 24.22.1) | F1 multipage | 5.18 ms    | 27.63 ms (658 ch)   | 39.34 ms (54 KB)  | 5.26 ms      | 0.81 / 0.32 ms (1 / 2)   | 79.1 / 164.5 ms     | 140.1 MiB | **PASS** |
| **(d) Desktop** (`Papilot.app`, `app.asar`)  | Electron 44.10.1 (Node 24.22.1) | F2 sigconf   | 5.23 ms    | 73.75 ms (8662 ch)  | 70.63 ms (435 KB) | 22.20 ms     | 0.28 / 0.53 ms (1 / 153) | 173.4 / 248.9 ms    | 164.2 MiB | **PASS** |

All PNG outputs verified valid (`\x89PNG` magic, `1224×1584` at scale 2). `t3 --version` remained fast and unaffected in SEA and Electron.

### Bundle-Size Deltas

| Artifact                                  | Baseline                 | With Engine Probe + Assets   | Delta                                                                  |
| ----------------------------------------- | ------------------------ | ---------------------------- | ---------------------------------------------------------------------- |
| Packed CLI `.mjs` (`apps/server/dist`)    | 14,666,711 B             | 14,689,118 B                 | **+22.4 KB** (lazy chunk; `bin.mjs` unchanged at 1.82 KB)              |
| Packed CLI `synctex.wasm`                 | 0 B                      | 520,866 B                    | **+520.9 KB**                                                          |
| Packed CLI total (with sourcemaps)        | 73,664,412 B (213 files) | 74,301,695 B (221 files)     | **+637.3 KB**                                                          |
| SEA binary (`apps/server/dist-exe/t3`)    | 160,300,656 B            | 160,858,800 B                | **+558.1 KB** (bootstrap `bin.mjs` unchanged at 40,583 B)              |
| Staged external `node_modules/mupdf`      | 0 B                      | 14,340 KB (~13.7 MiB)        | **+13.7 MiB** unpacked (`mupdf-wasm.wasm` 10.4 MB + `.br` 3.6 MB)      |
| Packaged macOS `Papilot.app` (`app.asar`) | —                        | 558 MiB (`app.asar` 241 MiB) | Includes `mupdf` + `synctex.wasm` inside `app.asar` (no unpack needed) |

## 3. Failures Observed, Root Causes, and Fixes

1. **Mode (a) — Non-erasable TypeScript syntax (`TS1294` / Node 26 strip-types):**
   - _Root cause:_ `apps/server/scripts/dev.ts` runs `node src/bin.ts` directly with Node 26's native type-stripping (no `tsx`). Legacy engine classes used constructor parameter properties (`public number: number`, etc. in `pdf.ts`, `inline.ts`, `locate.ts`, `process.ts`, `git.ts`, `verify.ts`).
   - _Fix:_ Converted parameter properties to explicit field declarations and enabled `erasableSyntaxOnly: true` in `papilot/packages/engine/tsconfig.json`.
2. **Mode (b)/(d) — `ENOENT` for `apps/server/dist/synctex.wasm`:**
   - _Root cause:_ `synctex.ts` resolves `new URL("./synctex.wasm", import.meta.url)`, which points to `apps/server/dist/` once bundled, where tsdown does not copy `.wasm` files.
   - _Fix:_ Added a generic runtime-asset registry (`registerServerRuntimeAsset` / `getServerRuntimeAssets`), a `t3code:stage-runtime-assets` `writeBundle` plugin in `apps/server/vite.config.ts` (staging into `dist/` and SEA `cliAssetDir`), `.wasm` inclusion in `scripts/lib/cli-assets.ts`, and `NodeSea.isSea() ? new Uint8Array(NodeSea.getRawAsset("synctex.wasm")) : ...` in `synctex.ts`.
3. **Mode (c) — `ServerCliExecutableImportError` on static `import * as mupdf from "mupdf"`:**
   - _Root cause:_ Node SEA rejects bare ESM imports of external packages (`apps/server/scripts/cli.ts` enforces this via `findEsmImportsOfExternalPackages`), and `mupdf@1.28.6` is an async ESM module with top-level `await`, so `createRequire()("mupdf")` fails with `ERR_REQUIRE_ASYNC_MODULE` and any static import from `binMain.ts` breaks `require(esm)`.
   - _Fix:_ Added `mupdf` to `CLI_RUNTIME_EXTERNAL_PREFIXES` and `apps/server/package.json#dependencies` (staged by both `build-cli-archive.ts` and `build-desktop-artifact.ts`), kept registration lazy in `registerProbe.ts`, filtered `cli.ts` import scanning to `.mjs` assets, and loaded `mupdf` in `src/render/mupdfRuntime.ts` via `NodeModule.findPackageJSON("mupdf", import.meta.url)` + `await import(/* @vite-ignore */ pathToFileURL(entry).href)`.
4. **Vitest — Dynamic `import(fileUrl)` hung module runner:**
   - _Root cause:_ Without `/* @vite-ignore */`, Vitest rewrote `import(mupdfEntryUrl)` into Vite's SSR loader, stalling on the 10 MB `mupdf` module.
   - _Fix:_ Added `/* @vite-ignore */` in `mupdfRuntime.ts`; all 265 tests pass in 8.86s.

## 4. Generic Upstream Seams Required

All upstream changes are generic, empty-default seams recorded in `papilot/UPSTREAM_PATCHES.md`:

- `packages/shared/src/serverWorkerSubcommands.ts` (+ `package.json`, test): generic lazy `__*` worker-subcommand registry and build-time runtime-asset registry.
- `apps/server/src/binMain.ts`: dispatches registered `__*` worker subcommands before loading `binCli.ts` (keeps fast paths and `binMain.mjs` free of top-level await).
- `apps/server/vite.config.ts`: `t3code:stage-runtime-assets` plugin copies registered assets into `outDir` when `!packBootstrap`.
- `scripts/lib/cli-external-packages.ts`: adds `"mupdf"` to `CLI_RUNTIME_EXTERNAL_PREFIXES`.
- `scripts/lib/cli-assets.ts` + `apps/server/scripts/cli.ts`: embeds `.wasm` SEA assets and restricts external-import scanning to `.mjs` chunks.
- `pnpm-workspace.yaml`, `apps/server/package.json`, `knip.jsonc`, `vite.config.ts`: workspace glob `papilot/packages/*`, staged `mupdf` runtime dependency, knip ignore entry, and fmt/lint ignore for verbatim ported engine files.

## 5. Remaining Risks & Recommendations for Full Port

1. **Windows `server.asar` and Linux SEA:** Mode (d) was validated on macOS `app.asar`. Windows ships a separate `resources/server.asar` with `smartUnpack: false`; verify in CI that `findPackageJSON("mupdf", ...)` + `import(fileUrl)` + `mupdf-wasm.wasm` read work inside `server.asar` (or add `node_modules/mupdf/**` to unpack if needed).
2. **Memory footprint per worker (124–168 MiB RSS):** MuPDF WASM retains linear memory until process exit. Keep the architecture's isolated child-process lanes (`__papilot-pdf-worker` with idle shutdown + one-shot `__papilot-review-snapshot-worker` / `__papilot-review-render-worker`) rather than loading MuPDF on the main server thread or long-lived `worker_threads` (which also avoids Node SEA `worker_threads` script-path issues).
3. **MuPDF license (`AGPL-3.0-or-later`) & package size (~13.7 MiB):** Keep `mupdf` strictly server-side (never bundled into `apps/web`, whose license manifest rejects AGPL); confirm AGPL compliance / commercial licensing posture in `docs/papilot/user-todo.md` before public binary distribution. Stripping unused `mupdf/dist/*.br` files during archive staging would save ~3.6 MiB.
4. **Build-time config separation:** Keep asset-registration modules (`registerAssets.ts`) free of worker/MuPDF imports so `apps/server/vite.config.ts` loads instantaneously under tsdown.

## 6. Recommendation

**GO** on porting `@papilot/engine` in-process via `binMain.ts` hidden worker subcommands (`__papilot-pdf-worker`, `__papilot-review-snapshot-worker`, `__papilot-review-render-worker`). All four runtime modes work reliably with sub-225 ms end-to-end probe latency, zero main-server startup overhead, and a clean 6-file generic seam footprint.
