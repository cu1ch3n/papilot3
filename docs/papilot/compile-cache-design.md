# Compiling manuscripts

Papilot runs latexmk and trusts its dependency tracking, exactly as a local LaTeX setup or Overleaf does. There is no Papilot-side cache, snapshot or freshness proof on top of it. This replaces the revision 1–4 designs (last at `0d5fc3b5d0`).

Code: [`compiler.ts`](../../papilot/packages/latex/src/compiler.ts) runs latexmk; [`ManuscriptService.ts`](../../papilot/server/src/services/ManuscriptService.ts) serializes compiles and publishes results; [`manuscriptRoutes.ts`](../../papilot/server/src/http/manuscriptRoutes.ts) serves them.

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

## Concurrency

- A project compiles one root document at a time.
- Requests that arrive during a compile coalesce into one follow-up compile after it finishes. Every coalesced caller gets that follow-up's result, and edits made during the first compile are picked up by it.
- A caller that disconnects detaches. Its compile, or the follow-up it asked for, still runs and its result reaches subscribers.
- Changing the root document cancels a running compile of the old one.

## Publishing

- After latexmk exits, the PDF and SyncTeX file are copied into a staging directory, which is then renamed to `<…>/published/<key>/`. The key hashes the document path, the PDF and the SyncTeX file, so a SyncTeX-only change gets a new key.
- latexmk only ever writes in `build/`. A published key directory is never modified.
- The build row's commit is the one-step switch to the new key. After it, older key directories and logs are deleted. A URL for an older key returns 404, and clients follow `build_updated`.
- The artifact route opens the file once and takes the size from that open handle, so a response never mixes two builds.
- A compile where latexmk had nothing to do produces the same key and reuses the existing directory, so viewers don't reload.
- **Problems** come from the TeX log plus BibTeX or biber's `<job>.blg`, for successful and failed builds alike.
- If latexmk produces a PDF despite errors (`-f`), that PDF is published with the errors listed.
- If it produces no PDF (a fatal error, `-halt-on-error` or a timeout), the last good PDF stays published. The build turns `failed` with the errors and warnings parsed from the logs.

## Cancel and timeout

- latexmk is spawned detached, in its own process group.
- Cancel, the 300 s timeout, project deletion and a root change all kill the group with SIGKILL (`kill(-pid)`). If a descendant still holds stdio 2 s after latexmk exits, the group is killed too.
- On Windows, `taskkill /PID <pid> /T /F` kills the tree and is awaited; a failure is reported instead of ignored. `/T` finds descendants through the leader, so the kill only runs while latexmk itself is alive. This is unverified on native Windows until Windows CI covers it.
- Nothing is wiped automatically, after a kill or otherwise. latexmk recovers from its own errors, and Clean rebuild covers the rest.

## Clean rebuild

`papilot.manuscript.compile` with `force: true` wipes the document's build directory and compiles from scratch. It is the escape hatch for the limitations below, and for a build interrupted by a kill or a crash.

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
- **A build killed mid-pass,** whose aux files may be half-written.

## Tests

| Requirement                                                                              | Test                                                                      |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| unchanged project runs no TeX pass; an edit shows in the PDF                             | `ManuscriptBuild.test.ts` "runs latexmk in place…" (real latexmk)         |
| a TeX error keeps the last good PDF and returns parsed errors                            | same test                                                                 |
| BibTeX diagnostics reach a ready build                                                   | "reports BibTeX diagnostics…" (real latexmk + bibtex)                     |
| requests coalesce; disconnects don't kill a compile or drop the follow-up                | "coalesces requests during a compile…"; the model test                    |
| per-key publishing, SyncTeX in the key, switch on commit, failed staging changes nothing | "publishes each build into its own directory…"                            |
| cancel kills the whole tree; Windows taskkill is awaited and failures surface            | `compiler.test.ts` "cancel kills…" (real processes), "on Windows awaits…" |
| only Clean rebuild wipes the build directory                                             | "wipes the build directory only for Clean rebuild…"                       |
| deletion cancels the compile and cleans up                                               | "deleting a project cancels its compile…"                                 |
