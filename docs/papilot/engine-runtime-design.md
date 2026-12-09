# Engine runtime and license policy

## Policy

- **No strong copyleft.** Nothing that ships may be GPL, AGPL or SSPL, including server-only and
  optional code. MuPDF (AGPL-3.0) stays out.
- **Weak copyleft is fine with notices.** LGPL and MPL packages ship with their license text and a
  source link, produced by upstream's notice generator (`scripts/lib/third-party-licenses.ts`,
  configured in `third-party-licenses.config.json`).
- Electron and upstream's other runtimes are ordinary dependencies; there is no per-component audit.

## The check

`node papilot/scripts/check-licenses.ts` runs in the `licenses` job of `papilot-ci.yml`. It runs
`pnpm licenses list --prod --json` (through `vp pm`) for two sets of importers:

- **app:** `apps/desktop`, `apps/server`, `apps/web` and their workspace dependencies;
- **mobile:** `apps/mobile` and `apps/mobile-nitro`.

It skips first-party `@t3tools/*` and `@papilot/*` packages and parses each license with
`spdx-expression-parse`, which accepts only identifiers on the SPDX list (`spdx-license-ids`,
matched case-insensitively). `OR` takes the most permissive branch, `AND` takes the least, and
`X WITH exception` counts as `X`. Permissive and weak copyleft licenses pass. Strong copyleft fails,
and so does anything else: missing metadata, proprietary text, unknown identifiers and non-SPDX
values.

pnpm lists only the platform packages it is configured to install. The `licenses` job sets
`pnpm_config_supported_architectures` to every shipping target (macOS, Linux and Windows on arm64
and x64), so it installs and lists every platform's binaries. pnpm also lists a target package it
skipped installing, as `Unknown` at a path that does not exist, so the check fails any listed
package that is not installed before it applies exceptions. A local run checks only the host
platform.

## Exceptions

`papilot/license-exceptions.json` is a reviewed list of `{name, version, license, reason}` entries.
An entry matches only its exact name and version, so an upgrade needs a fresh review. To add one:

1. Run the check and read the failing package's own license files.
2. Add an entry with the license the files actually grant and why the package may ship. Typical
   reasons are metadata that is missing or wrong, or a proprietary SDK that upstream already ships.
3. An entry that waives strong copyleft needs an explicit maintainer decision. The only one is
   `libatomic` (GCC Runtime Library Exception), which upstream's Linux CLI archive copies from the
   build host. It is not an npm package, so the check never sees it; the entry records the review.

## Engine package

`papilot/packages/engine` (`@papilot/engine`) is the PDF and LaTeX engine ported from Papilot 0.15.

- **PDF backend:** PDFium compiled to WebAssembly (`@embedpdf/pdfium`; MIT, with PDFium's
  BSD-3-Clause and Apache-2.0 notices in `src/render/pdfium.wasm.LICENSE`). It replaced the AGPL
  MuPDF backend.
- **SyncTeX:** the SyncTeX parser compiled to `synctex.wasm` (MIT and zlib).
- **Runtime assets:** `@papilot/engine/assets` registers both WASM files, and the server build
  stages them next to `dist` and the SEA.
- **Fixes over the port:**
  - The column classifier keeps tables and three-column layouts from being read as two columns.
  - Page-tree validation (reading `/Count` and `/Kids` directly or through an indirect reference)
    requires every `/Pages` node's `/Count` to equal its real leaves, rejects
    cycles and duplicate kids, and requires the walked page list to match PDFium's page object
    numbers. Otherwise page metadata fails closed.
  - Time budgets: the inspector gives each page a step and wall-clock budget. The PDF probe runs as
    a worker subprocess (`__papilot-pdf-probe`) that re-invokes the server: the SEA binary, or the
    `bin.mjs`/`bin.ts` entry that the `@papilot/server` bootstrap registers. Other callers pass
    `entryPath`; the probe never falls back to `process.argv[1]`. The worker is killed with SIGKILL
    when its job budget (`timeoutMs`) runs out.
