# Spike Report: Engine Runtime & Worker Viability (`@papilot/engine`)

**Decision: GO for in-process worker port and shipping with PDFium (`@embedpdf/pdfium@2.15.1`, MIT + BSD-3-Clause/Apache-2.0).** MuPDF (`AGPL-3.0-or-later`) has been completely removed from the workspace, lockfile, builds, and docs (`pnpm why -r mupdf` is empty; `pnpm-lock.yaml` has zero `mupdf` entries). The isolated `binMain.ts` worker-subcommand model, `pdfium.wasm`, `synctex.wasm`, and custom `node:zlib` PNG + SVG pipeline pass every asserted step across all four shipping modes on macOS arm64 (Node 26.14.0 and Electron 44.10.1 / Node 24.22.1) from clean extracted artifacts outside the checkout with **zero** external `node_modules` required for PDF rendering.

See [`docs/papilot/spikes/pdf-backend.md`](./pdf-backend.md) for the full PDF backend research and decision record.

## 1. Ported Unit Tests & Package Hygiene (`@papilot/engine`)

Ported the render pipeline (`src/render/*`) and minimal diff/source core (`src/core/{diff,sequence,rectangles,tex-source,outline,text-edits,files,verify,bib,legacy-state,commands,platform,process,git}`) into `papilot/packages/engine` under MIT (`Copyright (c) 2026 Cui Chen` above `Copyright (c) 2026 Papilot contributors`), with `cross-spawn@7.0.6` restored and statically imported in `commands.mjs`.

- **PDFium backend behind `PdfBackendAdapter` (`src/render/pdfAdapter.ts`):**
  - `src/render/pdfiumRuntime.ts` loads `pdfium.wasm` (`4,646,932 B` = 4.43 MB) via `NodeSea.isSea() ? NodeSea.getRawAsset("pdfium.wasm")`, sibling staged asset (`apps/server/dist/pdfium.wasm` / `app.asar`), or `@embedpdf/pdfium/pdfium.wasm` in source/dev.
  - `src/render/png.ts`: zero-dependency `node:zlib` RGB/RGBA/Gray PNG encoder.
  - `src/render/svg.ts`: clipped SVG serializer with `<defs>`/`<use>` glyph paths from `FPDFFont_GetGlyphPath`, vector `<path>` + `<clipPath>`, and raster `<image>` fallback for images, shadings, and symbolic null-path glyphs (`CMEX10`), with no `data-text` attribute.
  - `src/render/glyphs.ts`, `src/render/pdf.ts`, `src/render/paint.ts`: implemented on PDFium (`FPDFText_*`, `FPDFFont_GetGlyphPath`, `FPDFPageObj_*`, `FPDFPageObj_SetIsActive` selective rendering) with zero MuPDF imports.
  - `tests/pdfFixture.ts`: shared synchronous `@cantoo/pdf-lib@2.11.1` test fixture helper replacing all `new mupdf.PDFDocument()` builders. Annotated-PDF export (`src/server/annotated-pdf.ts`, out of spike scope) will use `@cantoo/pdf-lib` + `fontkit`.
- **Notices & copyleft CI guard:**
  - `pdfium.wasm`, `pdfium.wasm.LICENSE`, `synctex.wasm`, and `synctex.wasm.LICENSE` are staged via `PAPILOT_ENGINE_RUNTIME_ASSETS` (`src/render/runtimeAssets.ts`) into `apps/server/dist/`, Electron `app.asar`, and Node SEA assets, and included in generated CLI/desktop third-party notices (`third-party-licenses.config.json`).
  - `scripts/lib/third-party-licenses.ts` enforces `disallowCopyleftLicenses: true` across production dependencies, emitted `bundledModuleIds`, and `customNotices` (WASM/assets), rejecting AGPL/GPL/LGPL while respecting dual-licensed permissive `OR` options (e.g. `jszip`'s `MIT OR GPL-3.0-or-later`). `apps/web/vite.config.ts` enables it globally with only the two pre-existing upstream LGPL-3.0 packages (`@breezystack/lamejs`, `heic-to`) grandfathered; `@papilot/server` passes with an empty allowlist.
- **Out of spike scope:** `src/render/positions.ts` (used by Papilot 0.15's review flow at `engine/src/core/review.ts:353`, `stripTops`), `src/render/worker.ts` (standalone render worker, to be wired behind `__papilot-review-render-worker`), and `src/server/annotated-pdf.ts` (to be ported on `@cantoo/pdf-lib` + `fontkit`).
- **Test counts (Node 26.14.0, `vp test`, 0 changed assertions in the 265 ported tests):**
  - `@papilot/engine`: **10/10 files, 273/273 passing** — 8 ported suites (`align` 143, `paint` 41, `render` 32, `reading-flow` 21, `tex-source` 14, `plan` 8, `files` 4, `sequence` 2 = 265, **zero assertions weakened or changed**) + `probe.test.ts` (5) + `process.test.ts` (3).
  - Seam & notice suites: `@papilot/server` (`workers.test.ts`, 2/2), `serverWorkerSubcommands.test.ts` (2/2), `third-party-licenses.test.ts` (6/6, including fake AGPL/GPL/LGPL package, bundled-module, and custom-WASM rejection tests).
  - Implementation tunings that avoided changing any ported assertions: (1) column-gutter split threshold `Math.max(refSize * 1.8, 16)` in `extractTextLayout` for two-column prose; (2) snapping float32 `FPDFText_GetLooseCharBox` values to `1e-4 pt` plus a `0.01 pt` anchor clip pad in `paint.ts` so float32 ULP drift across translations never straddles PDFium's `0.0` pixel-grid glyph hinting boundary; (3) computing `PdfPage.search()` rects from `FPDFText_GetLooseCharBox` so search bounds match `page.lines`/`page.words`.

## 2. Mode × Step Results Matrix (PDFium vs MuPDF Baseline)

Fixtures (asserted inside the worker with `--min-pages`, `--min-text`, `--expect-text`, `--min-inverse`, `--min-forward`, `--expect-inverse-file`; negative assertions verified to exit non-zero in packed CLI, SEA, and Electron ASAR):

- **F1 (multipage):** 3-page `amsmath`+`hyperref` LaTeX doc compiled with `latexmk -pdf -synctex=1` (227 chars, 21.5 KB PNG).
- **F2 (tricky-sigconf):** 2-column ACM `sigconf` fixture from 0.15 (`issue-266-fixed-pdfs/sigconf-numbered-rich-after`, 332 KB PDF, 30.8 KB `.synctex.gz`, **8,662 chars** and **872 words** on page 1 — identical text/word counts to MuPDF, 537 KB PNG).

| Mode                                                       | Runtime                         | Fixture      | Open   | Text Extract      | Page 1 PNG        | SyncTeX Open | Inv / Fwd                | Worker Time (vs MuPDF)  | Wall Time (vs MuPDF)       | Peak RSS (vs MuPDF)       | Status   |
| ---------------------------------------------------------- | ------------------------------- | ------------ | ------ | ----------------- | ----------------- | ------------ | ------------------------ | ----------------------- | -------------------------- | ------------------------- | -------- |
| **(a) Source** (`src/bin.ts`)                              | Node 26.14.0                    | F1 multipage | 6.7 ms | 28.6 ms (227 ch)  | 24.9 ms (21.5 KB) | 20.8 ms      | 0.29 / 0.40 ms (1 / 2)   | 82.9 ms (115.8 ms)      | 591.0 ms (344.1 ms)        | 140.0 MiB (131.6 MiB)     | **PASS** |
| **(a) Source** (`src/bin.ts`)                              | Node 26.14.0                    | F2 sigconf   | 8.1 ms | 70.5 ms (8662 ch) | 50.2 ms (537 KB)  | 33.5 ms      | 0.42 / 0.66 ms (1 / 153) | **164.9 ms** (206.0 ms) | **258.4 ms** (341.7 ms)    | **157.6 MiB** (169.2 MiB) | **PASS** |
| **(b) Packed CLI** (clean `/tmp`, `dist/bin.mjs`, no `nm`) | Node 26.14.0                    | F1 multipage | 5.3 ms | 25.1 ms (227 ch)  | 23.5 ms (21.5 KB) | 6.3 ms       | 0.28 / 0.39 ms (1 / 2)   | **62.0 ms** (97.4 ms)   | **115.2 ms** (165.7 ms)    | 125.0 MiB (120.6 MiB)     | **PASS** |
| **(b) Packed CLI** (clean `/tmp`, `dist/bin.mjs`, no `nm`) | Node 26.14.0                    | F2 sigconf   | 8.8 ms | 80.1 ms (8662 ch) | 48.1 ms (537 KB)  | 9.3 ms       | 0.38 / 0.67 ms (1 / 153) | **149.1 ms** (185.0 ms) | **206.4 ms** (248.8 ms)    | **144.9 MiB** (156.6 MiB) | **PASS** |
| **(c) SEA** (clean `/tmp`, single `t3` binary)             | Node 26.14.0                    | F1 multipage | 5.6 ms | 22.6 ms (227 ch)  | 23.2 ms (21.5 KB) | 5.0 ms       | 0.30 / 0.39 ms (1 / 2)   | **58.1 ms** (77.4 ms)   | **104.7 ms**\* (3479.7 ms) | 132.7 MiB (120.1 MiB)     | **PASS** |
| **(c) SEA** (clean `/tmp`, single `t3` binary)             | Node 26.14.0                    | F2 sigconf   | 8.5 ms | 65.5 ms (8662 ch) | 48.0 ms (537 KB)  | 9.3 ms       | 0.55 / 0.80 ms (1 / 153) | **134.5 ms** (175.2 ms) | **192.1 ms** (232.9 ms)    | **149.8 MiB** (156.7 MiB) | **PASS** |
| **(d) Electron ASAR** (clean `/tmp/app.asar`, no `nm`)     | Electron 44.10.1 (Node 24.22.1) | F1 multipage | 5.2 ms | 18.4 ms (227 ch)  | 22.7 ms (21.5 KB) | 10.2 ms      | 0.20 / 0.31 ms (1 / 2)   | **57.8 ms** (79.1 ms)   | 16,289.2 ms\* (164.5 ms)   | **131.9 MiB** (140.1 MiB) | **PASS** |
| **(d) Electron ASAR** (clean `/tmp/app.asar`, no `nm`)     | Electron 44.10.1 (Node 24.22.1) | F2 sigconf   | 6.1 ms | 56.8 ms (8662 ch) | 49.7 ms (537 KB)  | 27.9 ms      | 0.51 / 0.69 ms (1 / 153) | **143.5 ms** (173.4 ms) | **213.2 ms** (248.9 ms)    | **147.2 MiB** (164.2 MiB) | **PASS** |

\* Cold first launch of a freshly created macOS SEA binary (`5,557.8 ms` wall; warm F1 `104.7 ms`) or freshly unpacked `Electron.app` (`16,289.2 ms` wall on F1; subsequent F2 `213.2 ms` wall) includes one-time macOS Gatekeeper / code-signature scanning. Across all four modes on F2 (`sigconf`), PDFium is **17–23% faster** in worker time, **14–24% faster** in wall time, and uses **7–17 MiB less peak RSS** than MuPDF.

### WASM & Artifact Size Comparison (PDFium vs MuPDF)

| Artifact                                | MuPDF (`1.28.6`, AGPL)             | PDFium (`@embedpdf/pdfium@2.15.1`, MIT + BSD-3/Apache-2.0) | Delta                                                           |
| --------------------------------------- | ---------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------- |
| PDF engine WASM binary                  | `mupdf-wasm.wasm` **9.9 MB**       | `pdfium.wasm` **4.43 MB** (4,646,932 B + 14.1 KB notice)   | **-5.5 MB (-55%)**                                              |
| External `node_modules/` required       | `node_modules/mupdf` **13.7 MiB**  | **0 B** (JS wrapper bundled; WASM staged as runtime asset) | **-13.7 MiB** (eliminated from `CLI_RUNTIME_EXTERNAL_PREFIXES`) |
| Lazy probe chunk (`pdfProbeWorker.mjs`) | 23.9 KB (external `mupdf`)         | 216.3 KB (54.7 KB gzip, self-contained wrapper)            | +192 KB JS (0 external deps)                                    |
| SEA binary (`apps/server/dist-exe/t3`)  | 160.9 MB (+ 13.7 MiB external)     | **165.7 MB** (fully self-contained, 0 external PDF files)  | **-8.9 MB net shipped size**                                    |
| Electron `app.asar` (server dist)       | Loaded `mupdf` from `node_modules` | **20.1 MB** (`pdfium.wasm` + `synctex.wasm` inside ASAR)   | Self-contained inside `app.asar` (no `asarUnpack` needed)       |

## 3. Generic Upstream Seams (15 Upstream Files)

Removing MuPDF allowed reverting both `scripts/lib/cli-external-packages.ts` and `knip.jsonc` back to upstream (`pnpm check:upstream-diff` passes):

- **Worker & runtime-asset seam (6 files):** `packages/shared/src/serverWorkerSubcommands.{ts,test.ts}`, `packages/shared/package.json`, `apps/server/src/binMain.ts`, `apps/server/vite.config.ts`, `apps/server/scripts/cli.ts`.
- **SEA asset embedding & server dep (2 files):** `scripts/lib/cli-assets.ts`, `apps/server/package.json` (`@papilot/server` only; no `mupdf`).
- **Notices & copyleft CI guard (4 files):** `scripts/lib/third-party-licenses.{ts,test.ts}` (`disallowCopyleftLicenses` + `disallowedPackagesByBundle`), `apps/web/vite.config.ts`, `third-party-licenses.config.json` (PDFium + SyncTeX/zlib custom notices).
- **Workspace & verbatim lint scope (3 files):** `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `vite.config.ts` (rewritten `pdf.ts`, `glyphs.ts`, `paint.ts` removed from `VERBATIM_PORTED_ENGINE_FILES` so they are linted and formatted).

## 4. Remaining Follow-Ups (Post-Spike)

1. **Annotated-PDF export (C12, `src/server/annotated-pdf.ts`):** Port onto `@cantoo/pdf-lib` + `fontkit` with bundled permissive Latin/Symbols + CJK fallback fonts when porting the manuscript export route.
2. **Windows `server.asar` and Linux SEA:** Mode (d) was validated on macOS `app.asar`; verify Windows `resources/server.asar` (`smartUnpack: false`) and Linux SEA in CI.
3. **Worker memory lifecycle (125–158 MiB RSS):** Keep isolated child-process worker lanes (`__papilot-pdf-worker` with idle shutdown + one-shot review workers) rather than loading PDFium WASM on the main server thread.
