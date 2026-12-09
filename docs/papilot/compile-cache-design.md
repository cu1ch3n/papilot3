# Compiling manuscripts

Papilot runs latexmk and trusts its dependency tracking, exactly as a local LaTeX setup or Overleaf does. There is no Papilot-side cache, snapshot or freshness proof on top of it. This replaces the revision 1–4 designs (last at `0d5fc3b5d0`).

Code: [`compiler.ts`](../../papilot/packages/latex/src/compiler.ts) runs latexmk; [`ManuscriptService.ts`](../../papilot/server/src/services/ManuscriptService.ts) serializes compiles and publishes results.

## What runs

One latexmk per document, in place on the project. The working directory is the root document's directory, and `-outdir` is a persistent per-document build directory, `<stateDir>/papilot/builds/<project>/<document>/build`.

```
latexmk -norc [-r <project latexmkrc>] -pdf|-pdfxe|-pdflua -outdir=<build> -jobname=<job>
        -recorder -synctex=1 -interaction=nonstopmode -no-shell-escape
        -f|-halt-on-error -file-line-error ./<main>.tex
```

- `-norc` skips system and user rc files. A project latexmkrc is used only when it is configured, or detected and enabled.
- `-f` lets latexmk finish bibtex, makeindex and reruns after a recoverable error, so a PDF with errors still appears. The `haltOnError` setting swaps it for `-halt-on-error`.
- `-recorder` writes the `.fls` that latexmk uses to track inputs.
- `SOURCE_DATE_EPOCH` is noon UTC of the current day unless the server environment sets it, so unchanged sources give a byte-identical PDF within a day.

**Every compile request runs latexmk.** When nothing changed, latexmk runs no TeX pass (about 0.15 s). That is the cache.

A project configured for PhiTeX runs `phitex compile` with the same build directory, cancel and publishing rules.

## Concurrency

- A project compiles one root document at a time.
- Requests that arrive during a compile coalesce into one follow-up compile after it finishes. Every coalesced caller gets that follow-up's result, and edits made during the first compile are picked up by it.
- A caller that disconnects detaches. The compile continues and its result still reaches subscribers.
- Changing the root document cancels a running compile of the old one.

## Publishing

- After latexmk exits, the PDF, SyncTeX file and log are copied into `<…>/published/` through a temp file and a rename. latexmk only ever writes in `build/`, so the viewer never reads a half-written file.
- The build key is a hash of the document path and the PDF bytes. A compile where latexmk had nothing to do keeps the key, so viewers don't reload.
- Only one PDF per document is published. A URL for an older key returns 404, and clients follow `build_updated`.
- If latexmk produces a PDF despite errors (`-f`), that PDF is published with the errors listed.
- If it produces no PDF (a fatal error, `-halt-on-error` or a timeout), the last good PDF stays published. The build turns `failed` with the errors and warnings parsed from the log.

## Cancel and timeout

- latexmk is spawned detached, in its own process group.
- Cancel, the 300 s timeout, project deletion and a root change all kill the group with SIGKILL (`kill(-pid)`). On Windows, `taskkill /T /F` kills the tree.
- If a descendant still holds stdio 2 s after latexmk exits, the group is killed too.
- A `compiling` marker file sits beside the build directory while latexmk runs. It is removed when latexmk exits on its own, TeX errors included. If it is still there at the next compile (after a kill, a timeout or a server crash), the build directory is wiped first, because aux files may be half-written.
- A normal TeX error does not wipe anything; latexmk recovers from its own errors.

## Clean rebuild

`papilot.manuscript.compile` with `force: true` wipes the document's build directory and compiles from scratch. It is the escape hatch for the limitations below.

## Project deletion

Deleting a project, through T3's project hooks, cancels its compile and waits for latexmk to die. It then deletes the project's rows and renames its builds directory into trash before removing it, so a slow removal can never touch newer files. On startup, Papilot also removes the rows and directories of projects T3 no longer lists.

## Known latexmk limitations: use Clean rebuild

latexmk sees what the TeX recorder and its own log parsers report. The cases it misses are the same locally and on Overleaf:

- **Files read without the recorder:**
  - XeTeX font files, including fontspec `Path=`;
  - LuaTeX data read with `io.lines` or `lfs`;
  - anything a latexmkrc runs.
- **A file created where an earlier lookup failed:** `\IfFileExists`, `\graphicspath` order, or a new local `.sty` shadowing an installed one, when nothing else changed.
- **Values carried through the aux:**
  - a file read only in an early pass, whose value is then carried through the `.aux`;
  - a document whose aux content can settle on an old fixed point.
- **Timestamp-only changes:** latexmk compares file contents, so `\pdffilemoddate` output can lag a `touch`.
- **Changes to the TeX installation:** updated packages, font maps, `TEXMFHOME`.

## Tests

| Requirement                                                                                                | Test                                                                         |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| unchanged project runs no TeX pass; an edit shows in the PDF                                               | `ManuscriptBuild.test.ts` "runs latexmk in place…" (real latexmk)            |
| a TeX error keeps the last good PDF and returns parsed errors                                              | same test                                                                    |
| requests during a compile coalesce; disconnects don't kill it                                              | "coalesces requests during a compile…"                                       |
| cancel kills the whole tree                                                                                | `compiler.test.ts` "cancel kills latexmk's whole process tree…" (real procs) |
| the build after a kill, timeout or crash starts from a wiped dir; Clean rebuild wipes; a TeX error doesn't | "wipes the build directory…"                                                 |
| deletion cancels the compile and cleans up                                                                 | "deleting a project cancels its compile…"                                    |
