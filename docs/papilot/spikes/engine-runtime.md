# Spike Report: Engine Runtime & Worker Viability (`@papilot/engine`)

**Decision: GO for in-process worker port; NO-GO for shipping with MuPDF (AGPL).** The isolated `binMain.ts` worker-subcommand model, `synctex.wasm`, and worker pipeline pass every asserted step across all four shipping modes on macOS arm64 (Node 26.14.0 and Electron 44.10.1 / Node 24.22.1) from clean extracted artifacts outside the checkout. Before shipping, MuPDF (`AGPL-3.0-or-later`) will be replaced behind the backend-agnostic `PdfBackendAdapter` interface (`src/render/pdfAdapter.ts`) so the swap touches only the PDF adapter layer.

## 1. Ported Unit Tests & Package Hygiene (`@papilot/engine`)

Copied the render pipeline (`src/render/*`) and minimal diff/source core (`src/core/{diff,sequence,rectangles,tex-source,outline,text-edits,files,verify,bib,legacy-state,commands,platform,process,git}`) into `papilot/packages/engine` under MIT (`Copyright (c) 2026 Cui Chen` above `Copyright (c) 2026 Papilot contributors`), with `cross-spawn@7.0.6` restored and statically imported in `commands.mjs` (bundled into packaged runtimes) and `synctex.wasm.LICENSE` staged beside `synctex.wasm` and included in generated server notices (`third-party-licenses.json`).

- **Out of spike scope:** `src/render/positions.ts` (used by Papilot 0.15's review flow at `engine/src/core/review.ts:353`, `stripTops`) and `src/render/worker.ts` (the 0.15 standalone render worker, to be wired behind `__papilot-review-render-worker` in the full port) were excluded from this spike rather than dropped as unused.
- **PDF adapter boundary:** Added `src/render/pdfAdapter.ts` (`PdfBackendAdapter`, `PdfDocumentAdapter`, `PdfPageAdapter`, `PdfCharBox`, `PdfGlyphIdentity`, `PdfPaintObject`, `PdfRaster`, `PdfPngImage`, `PdfOutlineEntry`) in engine terms with zero MuPDF types; `PdfDocument`/`PdfPage` implement it and `pdfProbeWorker.ts` runs solely against `PdfBackendAdapter`.
- **Test counts (Node 26.14.0, `vp test`):**
  - `@papilot/engine`: **10/10 files, 273/273 passing** — 8 ported suites (`align` 143, `paint` 41, `render` 32, `reading-flow` 21, `tex-source` 14, `plan` 8, `files` 4, `sequence` 2 = 265) + `probe.test.ts` (5) + `process.test.ts` (3).
  - Seam & notice suites: `@papilot/server` (3/3), `serverWorkerSubcommands.test.ts` (2/2), `third-party-licenses.test.ts` (4/4).

## 2. Mode × Step Results Matrix

Fixtures (asserted inside the worker with `--min-pages`, `--min-text`, `--expect-text`, `--min-inverse`, `--min-forward`, `--expect-inverse-file`; negative assertions verified to exit non-zero in both packed CLI and SEA):

- **F1 (multipage):** 3-page `amsmath`+`hyperref` LaTeX doc compiled with `latexmk -pdf -synctex=1` (87 KB PDF, 2.8 KB `.synctex.gz`, 430 chars, 44.7 KB PNG).
- **F2 (tricky-sigconf):** 2-column ACM `sigconf` fixture from 0.15 (`issue-266-fixed-pdfs/sigconf-numbered-rich-after`, 332 KB PDF, 30.8 KB `.synctex.gz`, 8,662 chars, 221 lines / 872 words on page 1, 435 KB PNG).

| Mode                                              | Runtime                         | Fixture      | Open    | Text Extract      | Page 1 PNG        | SyncTeX Open | Inv / Fwd                | Worker Time | Wall Time   | Peak RSS  | Status   |
| ------------------------------------------------- | ------------------------------- | ------------ | ------- | ----------------- | ----------------- | ------------ | ------------------------ | ----------- | ----------- | --------- | -------- |
| **(a) Source** (`src/bin.ts`)                     | Node 26.14.0                    | F1 multipage | 12.1 ms | 30.4 ms (430 ch)  | 36.4 ms (44.7 KB) | 35.7 ms      | 0.29 / 0.39 ms (1 / 9)   | 115.8 ms    | 344.1 ms    | 131.6 MiB | **PASS** |
| **(a) Source** (`src/bin.ts`)                     | Node 26.14.0                    | F2 sigconf   | 6.3 ms  | 87.3 ms (8662 ch) | 71.8 ms (435 KB)  | 38.5 ms      | 0.42 / 0.66 ms (1 / 153) | 206.0 ms    | 341.7 ms    | 169.2 MiB | **PASS** |
| **(b) Packed CLI** (clean `/tmp`, `dist/bin.mjs`) | Node 26.14.0                    | F1 multipage | 6.0 ms  | 38.1 ms (430 ch)  | 44.4 ms (44.7 KB) | 7.6 ms       | 0.34 / 0.42 ms (1 / 9)   | 97.4 ms     | 165.7 ms    | 120.6 MiB | **PASS** |
| **(b) Packed CLI** (clean `/tmp`, `dist/bin.mjs`) | Node 26.14.0                    | F2 sigconf   | 7.5 ms  | 96.7 ms (8662 ch) | 71.0 ms (435 KB)  | 7.8 ms       | 0.35 / 0.66 ms (1 / 153) | 185.0 ms    | 248.8 ms    | 156.6 MiB | **PASS** |
| **(c) SEA** (clean `/tmp`, `t3`)                  | Node 26.14.0                    | F1 multipage | 5.1 ms  | 30.3 ms (430 ch)  | 35.1 ms (44.7 KB) | 5.6 ms       | 0.30 / 0.39 ms (1 / 9)   | 77.4 ms     | 3,479.7 ms* | 120.1 MiB | **PASS** |
| **(c) SEA** (clean `/tmp`, `t3`)                  | Node 26.14.0                    | F2 sigconf   | 5.5 ms  | 88.7 ms (8662 ch) | 70.4 ms (435 KB)  | 8.5 ms       | 0.36 / 0.66 ms (1 / 153) | 175.2 ms    | 232.9 ms    | 156.7 MiB | **PASS** |
| **(d) Desktop** (`Papilot.app`, `app.asar`)       | Electron 44.10.1 (Node 24.22.1) | F1 multipage | 5.2 ms  | 27.6 ms (658 ch)† | 39.3 ms (54 KB)†  | 5.3 ms       | 0.81 / 0.32 ms (1 / 2)†  | 79.1 ms     | 164.5 ms    | 140.1 MiB | **PASS** |
| **(d) Desktop** (`Papilot.app`, `app.asar`)       | Electron 44.10.1 (Node 24.22.1) | F2 sigconf   | 5.2 ms  | 73.8 ms (8662 ch) | 70.6 ms (435 KB)  | 22.2 ms      | 0.28 / 0.53 ms (1 / 153) | 173.4 ms    | 248.9 ms    | 164.2 MiB | **PASS** |

\* First-launch wall time on a freshly written 160 MB macOS Mach-O SEA binary includes OS code-signature/Gatekeeper scanning; the subsequent F2 invocation on the same binary ran in 232.9 ms wall time. Worker execution time stayed 77–206 ms across all runs, while parent-measured wall time ranged from 164.5 ms to 3,479.7 ms (233–344 ms warm). † Mode (d) was measured on the prior unsigned `Papilot.app` build (F1 v1 had 658 chars).

### Bundle-Size Deltas

| Artifact                                  | Baseline                 | With Engine Probe + Assets   | Delta                                                                      |
| ----------------------------------------- | ------------------------ | ---------------------------- | -------------------------------------------------------------------------- |
| Packed CLI `.mjs` (`apps/server/dist`)    | 14,666,711 B             | 14,690,589 B                 | **+23.9 KB** (lazy chunk; `bin.mjs` unchanged at 1.82 KB)                  |
| Packed CLI `synctex.wasm` + `.LICENSE`    | 0 B                      | 520,866 B + 2,309 B          | **+523.2 KB**                                                              |
| Packed CLI total (with sourcemaps)        | 73,664,412 B (213 files) | 74,311,971 B (217 files)     | **+647.6 KB**                                                              |
| SEA binary (`apps/server/dist-exe/t3`)    | 160,300,656 B            | 160,858,800 B                | **+558.1 KB** (bootstrap `bin.mjs` unchanged at 40,583 B)                  |
| Staged external `node_modules/mupdf`      | 0 B                      | 14,340 KB (~13.7 MiB)        | **+13.7 MiB** unpacked (removed once PDF backend replaces MuPDF)           |
| Packaged macOS `Papilot.app` (`app.asar`) | —                        | 558 MiB (`app.asar` 241 MiB) | Loads `mupdf` + `synctex.wasm` directly from inside `app.asar` (no unpack) |

## 3. Failures Observed, Root Causes, and Fixes

1. **Mode (a) — Non-erasable TypeScript syntax (`TS1294`):** Node 26 native strip-types rejected constructor parameter properties in `pdf.ts`, `inline.ts`, `locate.ts`, `process.ts`, `git.ts`, `verify.ts`. _Fix:_ Converted to explicit field declarations and enabled `erasableSyntaxOnly: true` in `papilot/packages/engine/tsconfig.json`.
2. **Mode (b)/(d) — `ENOENT` on `dist/synctex.wasm` & missing notice:** tsdown does not copy `.wasm` or `.LICENSE` assets. _Fix:_ Added generic `registerServerRuntimeAsset` + `t3code:stage-runtime-assets` plugin in `apps/server/vite.config.ts`, `.wasm`/`.LICENSE` support in `scripts/lib/cli-assets.ts`, `NodeSea.isSea()` raw-asset loading in `synctex.ts`, and a `customNotices` entry in `third-party-licenses.config.json`.
3. **Mode (c) — `ServerCliExecutableImportError` on `mupdf`:** SEA forbids bare external ESM imports and `mupdf@1.28.6` has top-level `await` (breaking `require(esm)`). _Fix:_ Kept `mupdf` in `CLI_RUNTIME_EXTERNAL_PREFIXES` + `apps/server/package.json#dependencies`, restricted `cli.ts` import scanning to `.mjs`, and loaded `mupdf` lazily in `mupdfRuntime.ts` via `NodeModule.findPackageJSON` + `import(/* @vite-ignore */ fileUrl)` (also preventing Vitest runner hangs).
4. **Windows process launching (`cross-spawn`):** `commands.mjs` dynamically `require()`d undeclared `cross-spawn`. _Fix:_ Restored `cross-spawn@7.0.6` in `@papilot/engine` and switched `commands.mjs` to a static ESM import so `tsdown` bundles it into packaged runtimes.

## 4. Generic Upstream Seams (17 Upstream Files)

All 17 upstream files touched by this spike are recorded in `papilot/UPSTREAM_PATCHES.md` (`pnpm check:upstream-diff` passes):

- **Worker & runtime-asset seam (6 files):** `packages/shared/src/serverWorkerSubcommands.{ts,test.ts}`, `packages/shared/package.json`, `apps/server/src/binMain.ts` (imports `@papilot/server/workers` and dispatches via `runRegisteredServerWorkerSubcommand`; unknown `__*` commands never load worker chunks), `apps/server/vite.config.ts` (imports `@papilot/server/build-assets` and stages `getServerRuntimeAssets()`), `apps/server/scripts/cli.ts`.
- **SEA assets & external staging (4 files):** `scripts/lib/cli-assets.ts`, `scripts/lib/cli-external-packages.ts`, `apps/server/package.json` (`@papilot/server` + staged `mupdf`), `knip.jsonc`.
- **Notices & web bundle guard (4 files):** `scripts/lib/third-party-licenses.{ts,test.ts}` (`disallowedPackagesByBundle`), `apps/web/vite.config.ts` (`disallowedPackagesByBundle: { web: ["mupdf"] }`), `third-party-licenses.config.json` (SyncTeX/zlib custom notice).
- **Workspace & verbatim lint scope (3 files):** `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `vite.config.ts` (fmt/lint ignores narrowed to the 37 verbatim-copied 0.15 files).

## 5. Remaining Risks & Next Steps

1. **MuPDF AGPL removal (blocking ship):** Upstream's third-party license generator does not reject AGPL on its own; we added `disallowedPackagesByBundle: { web: ["mupdf"] }` (verified in a real `@t3tools/web build` emitting 496 notices with `mupdf` strictly in `["server"]` and SyncTeX/zlib in `["desktop", "server"]`). MuPDF will be replaced completely behind `PdfBackendAdapter` before merging/shipping.
2. **Windows `server.asar` and Linux SEA:** Mode (d) was validated on macOS `app.asar`; verify Windows `resources/server.asar` (`smartUnpack: false`) and Linux SEA in CI once the replacement PDF backend is selected.
3. **Worker memory lifecycle (120–169 MiB RSS):** Keep isolated child-process worker lanes (`__papilot-pdf-worker` with idle shutdown + one-shot review workers) rather than loading PDF WASM on the main server thread.
