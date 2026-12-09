# Compile cache, process supervision and project lifecycle: Phase 1 redesign

Status: **proposal for maintainer review**. It covers branch `papilot/phase1-backend-v2`, based on `dd6c520afb`. No production code is changed by this document.

Scope: the three contested areas of the Phase 1 backend:

1. the compile build cache;
2. compile process supervision;
3. ensure/delete/recreate races.

It replaces the recorder-proof cache in `papilot/packages/latex/src/compiler.ts` and `papilot/server/src/services/ManuscriptService.ts`. Every scenario in the 15 review rounds is treated as an acceptance case (§5).

Measurements and behaviours below were taken on this machine: latexmk 4.87 (15 June 2025), TeX Live 2026 / MacTeX, macOS 26, Node 26.14.0. They use the production flag set: `-norc [-r rc] -pdf -outdir=… -jobname=… -recorder -synctex=1 -interaction=nonstopmode -no-shell-escape -f -file-line-error ./main.tex`. Spike IDs (A1, D3, G1, …) refer to the reproduction appendix.

## 0. Decision summary

1. **latexmk is the make.** Each `(project, document)` gets one persistent work directory. Every compile runs latexmk there. "latexmk had nothing to do" *is* the cache hit (0.15 s on a 246-page, 51 MB thesis). Papilot stops parsing recorder files to prove reusability.
2. **Papilot only adds work, never removes it** (the monotonicity rule). Papilot's checks can choose a fresh work directory or pass `-g`, which forces every rule to rerun. No Papilot check can skip latexmk, so a bug in Papilot code costs time, never a stale PDF.
3. **Eight real latexmk gaps were found and reproduced; each closes with a small, explicit addition** (§1.4):
   - deleted inputs;
   - helper-program inputs such as a makeindex style named in `.latexmkrc`;
   - edits during the run in which a file was first discovered;
   - new files that shadow a resolved dependency;
   - sticky failures;
   - `\include` from subdirectories under `-file-line-error`;
   - killed runs;
   - configuration and toolchain changes latexmk can't see.
4. **The work-directory stamp** covers what latexmk can't see: engine, rc content, rc-referenced files, TeX binaries, kpathsea environment, canonical directory and Papilot's own rc version. A mismatch means a fresh work directory.
5. **Published artifacts are immutable and content-addressed.** The key is `sha256(pdf ‖ synctex)`, stored in `artifacts/<key>/`. Clients never read the work directory latexmk is writing.
6. **Process supervision uses an anchor.** A tiny POSIX `sh` leader owns the process group and stays alive until Papilot releases it or Papilot dies. On release it SIGKILLs its own group. Papilot signals `-pgid` only while the anchor is unreaped, so the group ID provably can't have been reused. Safety needs no clocks, `kill(-pgid, 0)` probes or `ps` lookups.
7. **The caller settles immediately on abort or timeout.** Cleanup owns only the per-document work-directory lock. A run that can't be confirmed gone is reported as a possible leftover and its work directory is quarantined. Papilot never signals it again.
8. **Lifecycle is simplified by a host fact: T3 never reuses a project ID.** `project.create` rejects any existing row, deleted rows included. So delete is terminal, and every "recreate with the same ID" race is moot. The generation map, ensure retries and identity comparisons are deleted. All per-project writes stay inside the project actor.
9. **Size:** compiler.ts plus ManuscriptService.ts go from 4,663 lines to a target of ≤ 3,500 (§7). The ~700 lines of recorder, kpsewhich and manifest machinery go away. The ~285 lines of process-termination code are replaced by a ~150-line supervisor. Edits also get faster: a one-section edit takes 3.6 s instead of a 6.2 s cold rebuild, because the work directory keeps its aux state.
10. **Windows** keeps `taskkill /T /F` while the leader handle is held. It reports leftovers otherwise and never gives a false success. A Job Object helper is the planned closure (§2.6, §8).

---

## 1. Compile cache

### 1.1 What the cache is for and the correctness standard

User value, in priority order:

1. **Never a stale PDF.** If anything the document depends on changes, the next compile runs TeX.
2. **Edits cost what they require.** One edited chapter reruns the passes that edit needs, not a cold build.
3. **Unchanged projects compile almost instantly**, including after a server restart.
4. **Unrelated edits don't recompile.** Examples are notes, an unincluded chapter, a README, or another document's assets.

The standard is **Make semantics with a fail-run rule**. A rebuild happens exactly when a real input changed. Real inputs are sources, `\input`/`\include` files, `.bib`, `.sty`/`.cls`, images, makeindex styles, rc-selected files, the compile configuration and the TeX installation. When Papilot can't establish that, it runs more work, never less.

### 1.2 Why fifteen rounds didn't converge

The branch tries to **prove** a previous PDF is reusable. It parses `.fls` and `.fdb_latexmk` itself, resolves paths itself, exempts the TeX distribution through kpsewhich, and fingerprints the result into its own manifest (`compiler.ts:786-1226`, `ManuscriptService.ts:154-551`). Every round found another hole in that proof:

- recorder formats: fractional times, quoted paths, truncated or partial FDBs, UNC paths;
- path semantics: `symlink/..`, case, drive-relative paths, ancestor links;
- the distribution exemption: TEXMFHOME, editable symlinks, partial kpsewhich results;
- inputs the recorder never sees: the makeindex style.

Every hole fails in the dangerous direction: a stale PDF marked current. The proof also re-implements a database latexmk already keeps, with content checksums, in the build directory.

There is also a performance regression. Build directories are keyed by the pre-build tree hash (`ManuscriptService.ts:1793-1794`), so **every edit starts latexmk in an empty directory**, which is a cold build. On the thesis fixture that is 6.2 s per edit, against 3.6 s incremental. Papilot 0.15 (`/Users/chen/papilot/engine/src/core/build.ts:830-1116`) cloned the previous build's outputs so that latexmk ran incrementally: "latexmk compares contents, so an unchanged chapter causes no rerun". It also used a `.papilot` marker to force `-g` on a folder of unknown provenance. Option (b) is closer to what 0.15 shipped than the current branch is.

### 1.3 Options evaluated

Numbers come from the thesis fixture (§1.8).

| | (a) Hash whole project + config + TeX identity | (b) latexmk as make (chosen, with guards) | (c) In-memory reuse only | Current branch |
| --- | --- | --- | --- | --- |
| Unchanged recompile | ~25 ms hash, then reuse | 0.15 s (latexmk up-to-date check) | 0 ms in-session; cold after restart | stat manifest, then reuse |
| One-section edit | depends on the TeX strategy; with a cold dir 6.2 s | **3.6 s** (incremental passes) | 6.2 s | 6.2 s (fresh dir) |
| Unrelated file edit | **rebuild** (violates requirement 4) | no TeX run | rebuild | no TeX run |
| Stale-PDF exposure | workspace edits impossible; external inputs still need recorders | latexmk's model plus 8 closed gaps (§1.4); residuals in §1.12 | same as underlying model | 15 rounds of holes |
| Papilot-owned dependency logic | tree walk + recorder parsing for external files | none that can skip work | — | ~770 lines |
| Cross-session | yes (manifest) | yes (work dir persists) | no | yes |

Assessment:

- **(a)** removes the "recorder missed a workspace file" class by construction, and hashing is cheap: 254 files and 49 MB take 24 ms warm. But it rebuilds on every unrelated edit. That breaks the maintainer's explicit requirement 4, and an AI agent writing notes into the workspace would trigger it constantly. It still needs recorder parsing for files outside the project.
- **(c)** is strictly worse than (b). The work directory already gives cross-session reuse for free, and (c) still needs a staleness model within a session.
- **(b)** delegates dependency tracking to the tool that already does it with content checksums, per-rule reruns and helper-program awareness (bibtex, biber, makeindex, custom deps). The question is whether latexmk is good enough. §1.4 answers that empirically.

**Chosen: (b+).** latexmk is the make, guarded by a handful of monotone additions. Each addition fixes a reproduced latexmk gap and can only add work.

### 1.4 What latexmk actually tracks (evidence) and the gaps

latexmk reads its own `.fdb_latexmk`. It seeds its checksum cache from it and rehashes a file only when its sub-second mtime or size changed (`latexmk.pl` `fdb_get`, `rdb_read` line ~7928). A rule reruns when an input's MD5 differs. Before each run it captures source state (`rdb_update_files`, "source file data correspond to the file state just before the latest run").

| Spike | Scenario | latexmk 4.87 behaviour | Verdict |
| --- | --- | --- | --- |
| A2/A3 | no change; edit `notes.md` and an unincluded chapter | "All targets up-to-date", no TeX | ✅ precise |
| A4 | edit an `\include`d chapter | 1 pdflatex pass | ✅ |
| A5 | retarget image symlink to different bytes | rerun | ✅ (stat/MD5 follow the link) |
| A6 | replace image directory (ancestor) with a copy of other bytes | rerun | ✅ |
| K2/K3 | `\input{alias/../x.tex}`, `alias→b/deep`: edit `b/x.tex`; edit root `x.tex` | rerun; no rerun | ✅ latexmk stores the raw path and lets the OS resolve it |
| K4 | edit an absolute external input (`/…/ext/shared.tex`) | rerun | ✅ (all `.fls` inputs tracked, incl. TEXMFHOME/dist) |
| B3/B4/B5 | BibTeX: cited edit / uncited edit / second `.bib` | bibtex + pdflatex / bibtex only, PDF bytes unchanged / bibtex + pdflatex | ✅ |
| C3 | Biber `.bib` edit | biber + 2 passes | ✅ |
| E3 | glossaries (`glossaries_latexmkrc`) definition edit | rerun, new text | ✅ |
| F3 | LuaLaTeX + fontspec + makeindex edit | rerun | ✅ |
| G2 | already-known input edited **during** a run | latexmk reruns within the same invocation, final PDF has the edit | ✅ |
| **A7** | **delete an included image** | **"up-to-date", exit 0, PDF still shows image** | ❌ **G1** |
| **D3** | **edit `layout.ist` selected by `$makeindex = 'makeindex -s …ist …'`** | **"up-to-date", index heading unchanged** | ❌ **G2** |
| **G1/G3** | **input first discovered in this run, edited during that run** (first build, or a newly added `\input`) | **PDF has old text; next run "up-to-date"** | ❌ **G3** |
| **H2/H3** | **add `./lipsum.sty` shadowing the dist copy; add `figs/fig.pdf` next to `fig.png`** | **"up-to-date"; forced run shows the new file** | ❌ **G4** |
| **A2-A8, D2** | **previous run failed** | **latexmk reports the cached error without rerunning**, even after an environmental fix | ❌ **G5** |
| **A1** | **`\include{chapters/one}` with `-outdir` and `-file-line-error`** | **"I can't write on file `chapters/one.aux`", sticky failure** | ❌ **G6**. latexmk's subdir auto-creation matches `^! I can't write…`, which `-file-line-error` rewrites to `./main.tex:4: I can't…` (`latexmk.pl` ~6359). Confirmed by dropping the flag. **This also breaks the current branch.** |
| I1 | build killed mid-run | here latexmk happened to rerun, but the FDB and PDF may be partial | ⚠️ **G7** (unknown state) |
| — | engine, rc, TeX installation or kpathsea env change; workspace root moved | not modelled by latexmk | ⚠️ **G8** |

How each gap closes. Each fix is small, explicit and monotone.

| Gap | Fix | Size |
| --- | --- | --- |
| **G1** deleted input | Papilot rc sets the documented knob `$user_deleted_file_treated_as_changed = 2;`, loaded after the project rc. Verified: A11 reruns and fails correctly. | 1 line |
| **G2** helper inputs | (i) Spawn latexmk with `INDEXSTYLE=<doc dir><delim><existing>`. Otherwise `makeindex -s layout.ist` **cannot find the style at all** with Papilot's external out dir, because latexmk's default `$makeindex_fudge = 1` `cd`s into the out dir. Verified both ways. (ii) **rc-referenced files** go in the stamp: tokens in the latexmkrc that resolve to regular files under the workspace, fingerprinted by `(size, mtimeNs, ino)`. Editing `layout.ist` gives a new stamp and a fresh work dir. | ~40 lines |
| **G3** discovery-run edits | Post-run **FDB audit**: if any non-generated source of a rule (empty from-rule, not in that rule's `(generated)` list) has a recorded time ≥ that rule's `run_time`, the next run uses `-g`. On G1 the condition held (`sub.tex` 1796786120.49 ≥ run_time 1796786119.37) and on G3 (`newf.tex`). This reads latexmk's own database only to *add* work, so an unparseable FDB also means `-g`. | ~60 lines incl. G4 |
| **G4** shadowing | Pre-run **shadow audit**, two TeX lookup rules only: (1) a file directly in the doc dir whose basename equals the basename of a recorded *absolute* input; (2) a file with the same dir+stem as a recorded graphics input and another graphics extension. Either one, if newer than the last run start, means `-g`. | (in the above) |
| **G5** sticky failure | `state.run == "failed"` means the next run uses `-g`. The trade-off: documents that always error don't get the 0.15 s hit. That matches today's rule that only `ready` builds are reused, and 0.15's `closest()`, which skips builds with errors. | 1 rule |
| **G6** `\include` subdirs | Before each run, mirror the doc dir's non-hidden subdirectories into the out dir (`mkdir -p`, dirs only, depth/count bounded). No source parsing. | ~15 lines |
| **G7** killed or crashed run | The work-dir state file is written as `run: "incomplete"` before spawn and is only cleared after a normal exit, so the next run uses `-g`. | 1 rule |
| **G8** invisible config | Work-dir stamp (§1.6). A mismatch means a fresh work dir. | ~60 lines |

### 1.5 The model

```
<stateDir>/papilot/builds/<projectId>/
  docs/<docKey>/                  docKey = sha256(document relative path)[:16]
    work/                         latexmk -outdir (persistent; only the supervised group writes here)
      papilot-state.json          { v, stamp, run: ok|failed|incomplete|changed-during-run, lastRunStartMs }
      papilot.latexmkrc           Papilot's rc (G1 knob); versioned by PAPILOT_RC_VERSION
      main.fdb_latexmk, *.aux, …  latexmk-owned
  artifacts/<artifactKey>/        immutable: main.pdf, main.synctex.gz, main.log
```

A compile of `(project, document)`, run as one actor job:

1. **Stamp.** Compute the stamp (§1.6) and read `papilot-state.json`. If the file is missing or invalid, or `v` or `stamp` differ, quarantine the work dir (rename to `.trash-*`) and start a fresh one.
2. **Decide `-g`.** Force when the user asked for a clean build (that becomes a fresh dir instead), `run ≠ ok`, the FDB is missing or unparseable, or the shadow audit hits. The decision is a value; it can never mean "skip".
3. **Prepare.** Mirror subdirectories (G6). Write `run: "incomplete"` atomically.
4. **Run.** Spawn latexmk under the anchor (§2) with `-norc [-r project.rc] -r papilot.latexmkrc …` plus `-g` when forced, and `INDEXSTYLE` set.
5. **Classify** the exit as today: success, success-with-errors (`-f`) or failure.
6. **Post-run audit (G3).** Write `run: ok | failed | changed-during-run`.
7. **Publish** if a PDF exists. `artifactKey = sha256(pdf ‖ 0x00 ‖ synctex.gz)`. If it equals the current row's key, no copy is made: this is the cache hit. Otherwise clone-copy (`COPYFILE_FICLONE`) into `artifacts/<key>.tmp-*`, rename, commit the row, then prune.

There is **no Papilot code path that returns a build without step 4 having completed in that job.** latexmk's "up-to-date" is the only reuse decision in the system.

Why the work dir isn't served directly: pdflatex truncates and rewrites `main.pdf` in place, so hard links and direct serving would expose torn reads to range requests. Content addressing makes "artifact K has exactly these bytes" true by construction. `SOURCE_DATE_EPOCH` is fixed per day (`buildDate`), so identical rebuilds on the same day dedupe to the same key.

### 1.6 Exact key composition

**Work-dir stamp.** This is `sha256` over a canonical JSON of the fields below. A mismatch means a fresh work dir.

| Field | Why latexmk can't see it |
| --- | --- |
| `PAPILOT_WORKDIR_VERSION`, `PAPILOT_RC_VERSION`, argv template | Papilot's own behaviour |
| engine, compiler (`latexmk`/`phitex`), `haltOnError`, `allowShellEscape` | command-line semantics; aux files aren't portable across engines |
| document relative path, canonical cwd (realpath of the doc dir) | workspace root moves (`project.meta.update` can change `workspaceRoot`, `ProjectCommands.ts:213`); symlinked roots |
| latexmkrc: workspace-relative path + `sha256(content)` | rc is Perl that latexmk reads but doesn't track |
| rc-referenced files: `[(relPath, size, mtimeNs, ino)]` | G2 |
| TeX identity: for each of `latexmk`, the engine binary, `bibtex`, `biber`, `makeindex`, `makeglossaries`, a PATH lookup in Node (no subprocess) giving `realpath + size + mtimeNs`, or `absent` | a TeX Live year switch or a binary upgrade can leave old recorded files intact |
| kpathsea environment: `TEXINPUTS BIBINPUTS BSTINPUTS INDEXSTYLE TEXMFHOME TEXMFLOCAL TEXMFCNF TEXMFVAR TEXMFCONFIG TEXMFDOTDIR LUAINPUTS TFMFONTS T1FONTS ENCFONTS OPENTYPEFONTS TTFONTS OSFONTDIR` (raw values) | changes which file a lookup resolves to |

Deliberately **not** in the stamp:

- **The date.** `\today` isn't a dependency, as in Papilot 0.15 ("ordinary previews do not expire each day").
- **`PATH` itself.** Resolved binaries cover it without churn when PATH order changes.
- **File contents of the project.** latexmk tracks those.

**Force (`-g`) conditions:** `run ∈ {failed, incomplete, changed-during-run}`, the FDB is missing or unparseable while a work dir exists, or the shadow audit hits.

**Artifact key:** `sha256(pdf bytes ‖ 0x00 ‖ synctex.gz bytes)`, as 32 hex characters. The build row's `build_key` is the artifact key, so URLs and the client cache stay immutable per key.

### 1.7 What is read or hashed, and when

| When | Papilot reads | Cost on the thesis |
| --- | --- | --- |
| before spawn | latexmkrc content; stat of rc-referenced files; PATH lookups (about 6 binaries); `papilot-state.json`; FDB parse plus readdir of the doc dir and of recorded graphics dirs (shadow audit) | < 5 ms (FDB audit 0.5 ms for 363 sources) |
| during the run | latexmk stats every recorded input, and MD5s only those whose mtime or size changed | in the 0.15 s |
| after the run | FDB parse (G3); `sha256` of the output PDF and synctex | 0.5 ms + 37 ms (49 MB, streamed, async) |

All I/O is async. Nothing reads workspace file contents except the latexmkrc.

### 1.8 Cost on a thesis-sized project

The fixture is generated by `gen.py` (appendix):

- 201 `.tex` files: `main` plus 20 `\include`d chapters in subdirectories, each with 9 `\input` sections;
- 50 PNG figures of ~1 MB each (49 MB on disk);
- a 300-entry `.bib` (natbib/bibtex), makeindex and hyperref.

The output is 246 pages and a 51 MB PDF.

| Operation | latexmk work | Wall time |
| --- | --- | --- |
| Cold build (empty work dir) | 4× pdflatex, 3× makeindex, 3× bibtex | **6.2 s** |
| Up-to-date check: the cache hit | none | **0.15 s** (Node → anchor → latexmk: 0.145 s steady, 0.26 s first) |
| Unrelated edit (`notes.md`) | none | 0.15 s |
| One-section text edit (chapter 7) | 2× pdflatex, makeindex, bibtex | **3.6 s** (current branch: 6.2 s cold) |
| Edit adding a label and a figure | 2× pdflatex, makeindex, bibtex | 4.1 s |
| One `.bib` entry edit | bibtex, 1× pdflatex | 1.8 s |
| For comparison, option (a): sha256 of all 254 files (49 MB) | — | 24 ms warm cache; stat walk 2 ms |
| Artifact hash of the 49 MB PDF | — | 37 ms |

The cache hit is ~120 ms slower than today's in-process manifest check. In exchange, every edit gets latexmk's incremental passes and the whole recorder-proof class goes away.

### 1.9 Invalidation rules

| Event | Detected by | Action |
| --- | --- | --- |
| Edit to any recorded input (workspace, absolute, TEXMFHOME, dist) | latexmk MD5 (mtime/size-gated) | latexmk reruns the affected rules |
| Symlink or ancestor-dir retarget to different bytes | latexmk (OS path resolution) | rerun |
| Recorded input deleted | latexmk + `$user_deleted_file_treated_as_changed=2` (G1) | rerun (usually a TeX error) |
| Previously missing input created | latexmk (files from "No file …" log lines are tracked as non-existent) | rerun |
| New file shadows a dependency (doc-dir basename of an absolute input; graphics stem) | shadow audit (G4) | `-g` |
| Input first discovered in a run and edited during that run | post-run FDB audit (G3) | next run `-g` |
| `.bib`/`.bst`, biber datasource, glossary files | latexmk rules | rerun the relevant rule(s) |
| makeindex style or other file named in the latexmkrc | stamp (G2) | fresh work dir |
| latexmkrc content, engine, compiler, halt/shell-escape, document | stamp | fresh work dir |
| TeX binaries change or kpathsea env changes | stamp | fresh work dir |
| Workspace root moved or canonical cwd changes | stamp | fresh work dir |
| Previous run failed, killed, crashed or interrupted | state `run ≠ ok` (G5/G7) | `-g` |
| FDB missing or unparseable in an existing work dir | audit parse | `-g` |
| `papilot-state.json` missing, invalid or old version | strict decode | fresh work dir |
| User "Force rebuild" | request flag | fresh work dir (clean build, as in 0.15) |
| Supervisor reports a possible leftover | cleanup outcome (§2.4) | quarantine the work dir; fresh one next time |

### 1.10 Persisted state and migration

- **SQLite `manuscript_builds`:** drop `tree_hash`, `config_hash` and `deps_json`. `build_key` becomes the artifact key. `pdf_path`, `synctex_path` and `log_path` point into `artifacts/<key>/`.
- **Migration `004_LatexmkWorkdirs`** (forward-only):
  - drop the three columns, which SQLite ≥ 3.35 supports;
  - delete all `manuscript_builds` rows;
  - remove legacy per-build directories under `builds/<projectId>/<32-hex>/`, staged to trash.
  The first compile after upgrade is a cold build. Nothing here has shipped on `main`, so the maintainer may prefer to squash 002 into 001 before first release (§8).
- **On disk:** `papilot-state.json` lives in the work dir. It's written atomically (temp file plus rename) and decoded strictly. Anything else counts as missing. It moves with the work dir on quarantine or delete, so it can't refer to a different directory's FDB.
- **Retention:** `MAX_RETAINED_BUILD_DIRS_PER_PROJECT = 2` now applies to **artifacts** per document. There is one work dir per document. Work dirs of documents that are no longer configured are pruned at startup reconciliation.

### 1.11 Behaviour on uncertainty

| Uncertainty | Behaviour |
| --- | --- |
| state file or stamp can't be read or verified | fresh work dir (cold build) |
| previous run outcome unknown or not `ok` | `-g` |
| FDB unreadable or unparseable (pre- or post-run audit) | `-g` |
| PATH lookup fails for latexmk | compile fails with "latexmk not found" (no run, no reuse) |
| anchor exits without a status line | run treated as failed and incomplete; nothing published |
| artifact copy or hash fails | compile fails; previous row unchanged |

### 1.12 Residual risks

These are documented and mitigated by **Force rebuild**, which gives a clean work dir:

1. **A content change that keeps both size and exact sub-second mtime** (deliberate `touch -r` restore). latexmk's model, like make's, assumes mtime moves.
2. **Inputs read by Perl code in the latexmkrc, or by custom-dependency scripts, whose names don't appear literally in the rc**, for example `"lay"."out.ist"`.
3. **Search-path shadowing outside the two audited rules**: new files in TEXMFHOME or TEXMFLOCAL, `TEXINPUTS=.//` subdirectories, fonts.
4. **Reads that bypass the TeX recorder**: LuaTeX `io.open`, shell-escape subprocesses (disabled by default), biber's own config file.
5. **A discovery-run edit written with an older mtime**, for example a sync tool restoring timestamps, during the first build.

Classes 2–4 apply equally to any recorder-based tracker, including the current branch. Only option (a) covers part of class 3, and only for workspace files.

### 1.13 PhiTeX

`compiler: "phitex"` has no latexmk database. Papilot always runs PhiTeX in the same work-dir layout, under the same supervisor and the same artifact publication. Any reuse is PhiTeX's own business. Papilot never reuses a PhiTeX build without running it.

---

## 2. Process supervision

### 2.1 Ownership model: the anchor

The previous design signalled `-pid` after the leader (latexmk) was gone, and tried to prove the group was still ours with probes and clocks. That can't be proven: once every member has exited, the PGID can be reused. The fix is to **make sure the group always has a member we control until we are done.**

Papilot spawns, detached (libuv `setsid`), `/bin/sh -c ANCHOR papilot-anchor <command> <args…>`. The script is inline, so there's no asset to package for the SEA build:

```sh
trap '' TERM INT HUP                          # the anchor ignores polite signals
exec 4<&0                                     # keep the release pipe (async lists get /dev/null)
( trap - TERM INT HUP; exec "$@" 3>&- 4<&- ) </dev/null &   # the job: default signals, no fd 3/4
job=$!
( while read -r _ <&4; do :; done; kill -KILL 0 ) 3>&- </dev/null &   # watcher: EOF => SIGKILL group
exec 4<&-
wait "$job"; echo "exit $?" >&3; exec 3>&-    # report the job's status on fd 3
wait                                          # live until the watcher kills the group (and us)
```

- **Release** means Papilot closes the anchor's stdin. The watcher sees EOF and SIGKILLs the whole group, including the anchor. Papilot uses this for normal completion (right after the status arrives), abort, timeout, delete and shutdown.
- **Parent death** closes the pipe the same way, so a crashed or SIGKILLed server leaves no TeX processes behind. The current branch has no answer for this.
- The job's own `kill 0` or `-pgid` SIGTERM can't kill the anchor (spike R4: status `exit 143` reported).

Measured on macOS (spikes R1–R4, L1):

| Case | Result |
| --- | --- |
| Normal exit with a TERM-ignoring, pipe-holding grandchild | status `exit 7`; group gone and `close` fired 13 ms after spawn |
| Abort at 300 ms of a long job | group gone at 302 ms |
| Job sends SIGTERM to its own group | anchor survives, reports `exit 143` |
| Node parent SIGKILLed | group gone, no leftovers |
| Real latexmk + pdflatex on the thesis, released at 700 ms | `sh, perl, sh, pdflatex` all gone at 711 ms; no leftovers |
| Missing binary | status `exit 126`. The runner pre-resolves latexmk via the PATH lookup (§1.6) to report a clear error. |

### 2.2 Signal rules (POSIX)

- **S1.** Papilot sends a signal only to `-anchor.pid`, and only while that `ChildProcess` has `exitCode === null && signalCode === null`, which means it's unreaped. An unreaped leader, even a zombie, holds both its PID and its group membership, so the group exists and is ours. No clock, sleep or event-loop stall can change that.
- **S2.** Signals are sent only from a timer callback, after re-checking S1. libuv reaps a batch of children and runs all their exit callbacks inside one poll-phase callback. A timer can't interleave with that batch, so this closes even the theoretical "reaped, exit event not yet delivered" window.
- **S3.** No positive-PID fallback; remove today's `kill(pid)` after a failed `kill(-pid)`. No `kill(-pgid, 0)` probing, `ps`, `/proc` or start-time identity.
- **S4.** The anchor kills its own group, which is always safe because it's a live member. Papilot's own SIGKILL is only a liveness fallback (§2.4).
- **S5.** **Once the anchor's exit is observed, Papilot never signals that group again.** Anything still alive past that point has escaped through `setsid`, double-fork or a daemon. It can't be identified safely, so it's reported, never signalled.

No wall-clock bound is part of safety. The 2.5 s POSIX window, the `performance.now` check before SIGKILL and the start-time probing are all deleted.

### 2.3 How the caller settles

`compileLatex` becomes `startLatexmk(…) → { result: Promise<RunOutcome>, abort(): void, done: Promise<CleanupOutcome> }`:

- `abort()` is idempotent and non-blocking. It closes the anchor's stdin.
- `result` resolves when the status line arrives and the anchor has exited, or rejects **immediately** on `abort()` or timeout. Stdio streams are destroyed at that point. Nothing ever waits on `close` after an abort.
- `done` resolves when the anchor's exit has been observed (`gone`), or at the deadline with `possible-leftover`.

In the actor:

- **Interrupt, cancel and supersede** call `abort()`, mark the job cancelled and reply to the job **at once**. `cancelCompile` replies `{ cancelled: true }` without waiting for cleanup. The RPC `onInterrupt` no longer awaits `settledDeferred`.
- **The per-document work-dir lock** is held from spawn until `done`. The next build of that document waits on `done`, which is ~10 ms normally and ≤ 2 s at worst. Builds of other documents and other projects don't wait.
- **Timeout** (`timeoutMs`, default 300 s) works like abort, plus a "timed out" failure for that job.
- **Delete** calls `abort()`, renames `builds/<projectId>` to trash and deletes the rows, without waiting on `done`. Project IDs are never reused (§3.1), so a straggler writing into the renamed or old path can only create garbage, which startup reconciliation removes.
- **Shutdown** releases every anchor and awaits all `done`s bounded by D1 + D2 in the service finalizer, then logs leftovers.

### 2.4 Cleanup handle and leftover reporting

After release, everything is driven by injected timers (`Clock`) so tests are deterministic:

- **D1 (1,000 ms) after release:** if the anchor hasn't exited and is still unreaped (S1/S2), send `SIGKILL` to `-pgid` **once**.
- **D2 (1,000 ms after D1):** if it still hasn't exited, set `done = possible-leftover`, log at warning level with `{projectId, document, pgid, phase}`, and quarantine the work dir. Quarantine is a rename to `.trash-*`; the next build gets a fresh dir. The lock is then released.
- **Anchor exits without a status line**, killed from outside: the run is failed and incomplete. If the job may have outlived it, the group is reported as a possible leftover and never signalled (S5).

The outcomes are exactly `gone` and `possible-leftover`. There is never a false `gone`.

### 2.5 POSIX specifics

- `/bin/sh` is bash 3.2 in POSIX mode on macOS and dash on Debian/Ubuntu. The script uses only POSIX features: `trap ''`, `trap -` in a subshell, explicit `<&4` on an async list, `wait PID`, `kill -KILL 0`. CI runs R1–R4 on Linux to cover dash.
- `detached: true` makes the anchor a session and group leader with no controlling terminal.
- Escapees (`setsid`) are the only residual. A later sandbox, cgroup (Linux) or Endpoint Security option could close it; Phase 1 doesn't attempt to.

### 2.6 Windows

There are no process groups or zombies, but Windows doesn't reuse a PID while any handle to the process is open. Node holds the child's handle until its exit is processed.

- **Leader:** latexmk, spawned directly with `windowsHide`.
- **Abort and timeout:** if the leader hasn't exited (handle held, so its PID isn't reusable), spawn `taskkill /PID <pid> /T /F` asynchronously with its own 2 s timeout. The caller settles immediately, as on POSIX.
- **`done`:** `gone` when the leader has exited and taskkill has exited or timed out. `possible-leftover` if the leader is still alive at D1 + D2. **Never taskkill after the leader has exited.** The PID's handle is about to be released and the parent-PID chain can point at reused PIDs.
- **Normal completion:** destroy stdio on leader exit; don't wait on `close`. Descendants orphaned before taskkill enumerates the tree can't be found safely. That's a documented residual, until Windows CI covers it.
- **Closure (§8):** a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, via a small native helper. All descendants join automatically. Abort becomes `TerminateJobObject`, and the OS kills the job when the server dies. That's the exact Windows analogue of the anchor.

---

## 3. Project lifecycle (ensure, configure, compile, delete)

### 3.1 The host fact that removes the race class

T3 loads project command state with deleted rows included (`apps/server/src/project/ProjectService.ts:425`, `readRow(projectId, { includeDeleted: true })`). `project.create` rejects any existing row (`apps/server/src/orchestration-v2/ProjectCommands.ts:167`: "already exists and cannot be created twice").

**A `ProjectId` is therefore an incarnation identity: once deleted, it never comes back.** Rounds 11–14 found four "pause, then recreate the same ID" races:

- delete removing the replacement's PDF;
- an in-flight ensure returning the previous project's config;
- the same root with different contents;
- concurrent ensures and generation bumps.

None of them can happen in production; only the test fake host allowed them.

The design pins the fact rather than defending against its absence:

- an `apps/server` test asserts that create → delete → create with the same ID is rejected;
- the Papilot fake host enforces the same rule.

If T3 ever allows ID reuse, the hook contract must carry an incarnation token (§8).

### 3.2 Model

- **One actor per project** (kept) owns every write for that project: paper config, build rows, the work-dir lock and deletion. Writer functions stay module-private to the actor (kept structural test).
- **Ensure** is one actor step. `host.getProject(id)`: if none, return `null`; if a row exists, return it; otherwise inspect the workspace asynchronously and `INSERT … ON CONFLICT DO NOTHING`, then reread. There's no retry loop, no generation and no root or title comparison, because the step is serialized against delete and IDs aren't reused.
  - If the root moves between the host read and the insert, the config may name a file that doesn't exist in the new root. The next compile fails with "root document missing" and re-detection fixes it. That's an error, never a stale PDF, and the stamp includes the canonical cwd.
- **Configure** is one actor step. The read-modify-write happens inside one write transaction (kept).
- **Delete** is one actor step:
  1. abort a running supervisor;
  2. fail the pending job;
  3. delete the rows in one transaction;
  4. atomically rename `builds/<projectId>` to `.trash-<projectId>-<uuid>`;
  5. reply;
  6. remove the trash asynchronously and surface errors (kept).
  The actor then closes. A later request for that ID starts a new actor whose host check returns `not_found` or `null`.
- **Startup reconciliation** is kept. A failed inventory deletes nothing. Orphaned rows and dirs are removed only against a successful inventory, along with stale `.trash-*` and work dirs of unconfigured documents.

### 3.3 Deleted from the lifecycle

- `projectLifecycleGen` and `bumpProjectLifecycleGen`;
- the 2-attempt ensure retry and the in-transaction `workspaceRoot`/title/generation comparisons (`ManuscriptService.ts:1226-1281`);
- the post-delete trash scan in `deletePaperForProject`, which startup reconciliation already covers.

---

## 4. Invariants

| # | Invariant | Enforcement |
| --- | --- | --- |
| I1 | No compile reply carries a ready build unless latexmk (or PhiTeX) completed in that job. latexmk "up-to-date" is the only reuse decision. | **By construction.** There is no reuse path. **Structural test:** a fake runner counts invocations; every non-superseded compile request maps to exactly one completed run. |
| I2 | Papilot's checks are monotone: their only outputs are `none` / `force (-g)` / `fresh`, and the runner always runs. | **By construction** (decision type). **Property test:** random stamps, states and FDB contents (truncated, fuzzed, missing) never yield "skip" and never yield `none` when an input is invalid. |
| I3 | Any unreadable, unverifiable or old-version work-dir state gives `force` or `fresh`. | **Property test** (as I2). |
| I4 | At most one supervised process group writes a work dir at a time; the next spawn waits for the previous `done`. | **Structural test** with a fake supervisor whose `done` is controlled. |
| I5 | Artifacts are immutable and content-addressed: `artifacts/<sha256(pdf‖synctex)>/` is written once via temp + rename. | **Structural test:** the same bytes give the same key and no write; different bytes give a new key. Routes reject paths outside `artifacts/`. |
| I6 | Clients never read the work dir. | **By construction** (row paths only point into `artifacts/`). **Test:** the route resolver rejects work-dir paths. |
| I7 | POSIX signals go only to `-pgid` of a Papilot-spawned anchor, only from timer callbacks, only while it's unreaped. | **By construction** (single `signalGroup`). **Property test:** random interleavings of exit, timers, abort and fake PGID-reuse probes; zero signals after the exit event. |
| I8 | No positive-PID signals and no ownership probes. | **Structural test:** `process.kill(` and `taskkill` appear only in the supervisor module; no `kill(…, 0)`. |
| I9 | The caller settles on abort or timeout without waiting for cleanup. | **Deterministic test** (TestClock): `done` never resolves, yet the interrupt and cancel replies arrive in the same tick and the timeout reply arrives at the deadline. |
| I10 | Each run ends in exactly one of `gone` or `possible-leftover`; never a false `gone`. | **Deterministic test:** the anchor never exits, giving SIGKILL at D1, `possible-leftover` plus quarantine at D2. |
| I11 | A server death leaves no supervised POSIX group alive. | **Real-process test** (POSIX CI, no TeX). |
| I12 | All per-project writes happen in the project actor. | **Structural** (module-private writers; existing backstop test). |
| I13 | A deleted `ProjectId` is never live again. | **Host test** in `apps/server`; the fake host enforces it. |
| I14 | Every compile request gets exactly one terminal reply; every subscriber's terminal event equals the snapshot. | **Existing deterministic model test** (kept). |
| I15 | No sync filesystem calls or synchronous PDF parsing in the compile path. | **Structural test:** sync `fs` APIs stubbed to throw across compile, publish and prune (extends the existing prune/collect test). |
| I16 | Every field in §1.6 changes the stamp. | **Table-driven unit test**, one case per field. |
| I17 | An input edited during its discovery run, or a new shadowing file, forces TeX on the next compile. | **Real latexmk fixtures** F9 and F10. |

---

## 5. Map of every finding in the review history

**E:** eliminated by the named design element. **M:** moot because the mechanism is gone. **K:** kept as an existing fix in non-contested code; the audit in §9 confirms it holds.

**Message 3** (review of `aa56de9e7c`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | latexmkrc trust: canonical path, no absolute paths, shell-escape off | K (`validateLatexmkrcPath`, shell-escape off). The rc content is now also in the stamp. |
| 2 | SyncTeX symlink escape | K |
| 3 | unbounded line numbers | K |
| 4 | option injection (`-name.tex`) | K (`./` arguments) |
| 5 | inconsistent outline scope | K. The audit found a new annotations scope mismatch (§9). |
| 6 | interrupt releases the semaphore while the process runs | E: work-dir lock until `done` (§2.3, I4) |
| 7 | Windows kills only the leader | E: `taskkill /T` while the handle is held; Job Object closure (§2.6) |
| 8 | supersede race | K (single pending slot in the actor) |
| 9 | stale PDF after `.bib`/figure/class/config edits | E: latexmk tracks inputs (B3, A5, K4); config is in the stamp |
| 10 | WASM in SEA | K |
| 11 | snapshot/subscribe gap | K |
| 12 | deletion cleanup and orphans | K + E: §3.2 |
| 13, 14 | concurrent clears; partial group patch | K |
| 15 | progress and cancellation terminal events | K (actor) |
| 16 | doubled problem prefix | K |
| 17 | unbounded buffers; whole-file artifact responses | K (bounded tail buffer, streaming routes) |
| 18 | artifact retention | E: per-document artifact retention + one work dir per document (§1.10) |

**Message 4:** MIT notice and SyncTeX license. K.

**Message 5** (review of `3c1092a1e9`)

| # | Finding | Disposition |
| --- | --- | --- |
| A | inventory failure deletes everything | K |
| B | lost concurrent annotation edits | K |
| C | dependencies hashed after TeX exits (mid-build edit) | M: no Papilot dependency hashing. Known inputs are handled by latexmk (G2 spike); discovery-run edits by the G3 audit. |
| D | unbounded numbers in anchors and annotations | K |
| E | supersede window before controller registration | K (actor) |
| F | stuck "building" | K (actor terminal rule) |
| G | progress buffer cap | K |
| H | pruning skipped on cancel | E: cancelled runs publish nothing and there are no per-build dirs to leak |
| I | swallowed delete errors | K |
| J | license not shipped | K |
| K | detected rc re-enabled | K |
| L | idle cancel reports success | K |

**Message 6** (review of `8ac03d70c6`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | deleted recorder-only dependency gives a stale PDF | E: G1 knob (spike A11), I17 |
| 2 | subscriber stuck on building | K |
| 3 | concurrent config edits | K |
| 4 | `latest` serves the wrong document | K |
| 5 | rejection fixtures prove nothing | K |
| 6 | memory bound untested | K |
| 7 | delete hook hides failure | K |

**Message 7** (review of `cca28af728`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | symlink checked instead of its target; `..fig.png` rejected | M: no Papilot path resolution. latexmk stats the recorded path (A5, A6, K2). |
| 2 | terminal-event races | K (actor + model test) |

**Message 8** (review of `6a2a8093fd`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | dead actor strands callers | K |
| 2 | live symlink retarget | M (A5) |
| 3 | acknowledged cancel commits ready | K (cancel check before commit, in the actor) |
| 4 | root change leaves the wrong document | K |
| 5 | case-insensitive path drops a dependency | M (no containment logic on dependencies) |
| 6 | escalation stops when the parent closes | E: the anchor kills the group regardless of the leader (R1) |
| — | mutations outside the mailbox; progress fiber; unbounded bus; model determinism | K |

**Message 9** (review of `049198a412`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | shutdown strands an acknowledged request | K (owned replies) |
| 2 | first-time detection writes outside the mailbox | E: ensure is one actor step (§3.2) |
| 3 | directory-symlink retarget; recorder-path dedupe | M (A6; no recorder walk) |
| 4 | terminal overflow loses history | K (resync marker) |
| 5 | model test determinism | K |
| — | Windows settles before taskkill exits | E (§2.6: `done` only on confirmed exit or a leftover report) |
| — | POSIX PGID reuse between probes | E: S1/S2 |

**Message 10** (review of `39661aee17`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | `symlink/..` collapsed lexically; external link gives empty deps | M (K2/K3: latexmk keeps raw paths; K4 tracks external inputs) |
| 2 | old-format manifests stay valid | M: no manifest. The state file has a strict version (§1.10). |
| 3 | POSIX identity probing; SIGTERM to a replacement | E: S1–S5 |
| 4 | Windows deadline semantics | E (§2.4/§2.6: one deadline from release, no false success) |
| 5 | delayed ensure recreates deleted state | E/M: actor step + IDs never reused (§3.1) |
| 6 | sync FS in production | E: I15 |
| 7 | model accepts a wrong building payload | K |

**Message 11** (review of `1cd1e5f0a4`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | edited absolute external input gives a stale PDF | M (K4: latexmk tracks it; no exemptions) |
| 2 | symlinked workspace root breaks hits | E: canonical cwd in the stamp, spawn in canonical cwd |
| 3 | old deletion removes the replacement's PDF | M (IDs never reused) + K (trash rename) |
| 4 | failed Windows kill can't settle | E: I9 |
| 5 | missing recorder files still cacheable | M. A missing FDB gives `-g`; latexmk runs without history. |
| 6 | descendant outlives the leader | E (anchor) |
| 7 | cache hits hash large assets on the loop | M (no Papilot dependency hashing; the artifact hash is streamed async) |
| 8 | model missing the build-start transition | K |
| 9 | drive-relative path treated as absolute | M |
| — | strict manifest decode | E (strict state-file decode) |
| — | prune batching | K |
| — | net line reduction | E (§7) |

**Message 12** (review of `a19a197724`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | fractional-time FDB parse drops `.bib` | M (latexmk reads its own FDB; B3/C3) |
| 2 | distribution exemption drops editable symlinks | M (no exemption) |
| 3 | timeout hangs on inherited pipes | E: anchor group kill; `result` never waits on `close` |
| 4 | in-flight ensure returns the previous project's config | M (§3.1) |
| 5 | kpsewhich hard timeout, memoization, identity | M: no kpsewhich; Node PATH lookup with no subprocess and no memo |
| 6 | escalation has no wall-clock check | M: safety doesn't depend on time (S1) |
| — | mutations (non-canonical recorder PWD, sync trash removal, exempting TEXMFHOME) | M / K (trash rename) |
| — | ctime on chmod causes spurious rebuilds | M (no ctime fingerprints) |

**Message 13** (review of `42f7b29ada`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | weak recorder validation | M |
| 2 | ensure identity (same root, different contents) | M (§3.1) |
| 3 | kpsewhich partial caching | M |
| 4 | UNC paths in the FDB | M for reuse decisions. The audit treats path strings opaquely, and parse failure gives `-g`. |
| 5 | kpsewhich test mutations | M |
| — | `@papilot/contracts` empty test | K |

**Message 14** (review of `cc35a23eb1`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | truncated FDB accepted | M for Papilot. A truncated latexmk FDB only arises from an interrupted run, which gives `-g` (G7). |
| 2 | concurrent ensures return null | M (no generation counter) |
| 3 | contracts suite exits 1 | K |
| — | mutations (header-less FDB, delete-gen bump) | M |

**Message 15** (review of `dd6c520afb`)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | FDB truncated before the producer rule | M (as M14.1) |
| 2 | timeout leaves a pipe-holding descendant | E: release gives a group SIGKILL by the anchor; cleanup continues after the caller settles (R1) |
| 3 | partial distribution-root memoization | M |
| — | mutation between rules | M |

**Latest review** (`dd6c520afb`, unsent)

| # | Finding | Disposition |
| --- | --- | --- |
| 1 | HIGH: signals a reused PG after the leader exits | E: S1/S2/S5. Signals only while the anchor is unreaped; never after the exit is observed (I7). |
| 2 | HIGH: makeindex style via `.latexmkrc` gives a stale PDF | E: G2. `INDEXSTYLE` + rc-referenced files in the stamp (D3 reproduced; F4 fixture). |
| 3 | MEDIUM: explicit abort waits for cleanup | E: I9 (§2.3) |
| 4 | MEDIUM: descendant test accepts natural exit | E: R1 uses a 30 s TERM-ignoring straggler and asserts it's gone ≤ 200 ms after release (§6.3) |
| 5 | LOW: regular file accepted as a distribution dir | M (no distribution dirs) |

Messages 1 and 2 were install and merge logistics, not findings.

---

## 6. Test strategy

### 6.1 Real MacTeX fixtures

These run on POSIX CI where TeX is present and are skipped when `latexmk` is missing. Each goes through `ManuscriptService.compile`, the production path. Assertions cover:

- whether TeX ran, from the latexmk transcript ("up-to-date" vs `Run number`);
- the artifact key: same or new;
- PDF text via the existing PDF reader, not `pdftotext`.

| ID | Fixture | Assertions |
| --- | --- | --- |
| F1 | plain + `\include` from a subdirectory + image | first build succeeds (G6); unrelated edit and unincluded chapter give the same key with no TeX; chapter edit gives a new key and the text; image delete reruns (G1); restore reruns |
| F2 | BibTeX, two `.bib` files | cited edit gives a new key and the text; uncited edit gives the same key; second-file edit gives a new key |
| F3 | Biber | `.bib` edit gives a new key and the text |
| F4 | makeindex with `layout.ist` selected in `.latexmkrc` (`-s layout.ist`) | builds with the external out dir (INDEXSTYLE); style edit gives a fresh work dir and a new index heading |
| F5 | glossaries (`glossaries_latexmkrc`) | definition edit changes the text |
| F6 | LuaLaTeX + fontspec + makeindex | edit gives a new key |
| F7 | small generated thesis (5 chapters × 3 sections, 4 images, bib, index) | cold, then up-to-date (same key), then a section edit with ≤ 2 pdflatex passes |
| F8 | image symlink retarget; ancestor dir retarget; `alias/../x.tex`; absolute external input | each gives a new key and the right text; root `x.tex` edit gives the same key |
| F9 | discovery-run edit: first build and a new `\input` | TeX reads `sub.tex`, then loops on `\IfFileExists{go.flag}` under a `\pdfelapsedtime` cap. The test edits `sub.tex`, then creates `go.flag`, so the ordering is deterministic with no sleeps. The next compile runs `-g` and shows the edit. |
| F10 | shadowing: add `./lipsum.sty`; add `figs/fig.pdf` beside `fig.png` | next compile runs TeX and shows the shadowing file |
| F11 | sticky failure: missing package fails; the package is then added to the project | rebuild succeeds; after any failure the next run carries `-g` |
| F12 | abort mid-pass, then recompile | state `incomplete` gives `-g` and a valid PDF; no TeX processes remain (anchor) |
| F13 | stamp: engine switch, rc edit, rc-referenced file edit, workspace root move | each gives a fresh work dir |

### 6.2 Deterministic process tests (no TeX)

These use an injected fake child, kill and taskkill, plus Effect `TestClock`.

| ID | Test | Kills mutation |
| --- | --- | --- |
| P1 | exit event, then every timer fires: zero kill calls | remove the S1 unreaped check |
| P2 | fake "original group gone, ID reused" (`kill(-pgid,0)` succeeds): zero kill calls after exit, and no probe calls at all | reintroduce probe-based escalation |
| P3 | `done` never resolves: interrupt, cancel and timeout replies arrive with no clock advance (timeout at the deadline) | caller awaits `done` / `close` |
| P4 | anchor ignores release: one SIGKILL `-pgid` at D1, `possible-leftover` and quarantine at D2 | no fallback; false `gone`; lock released before `done` |
| P5 | abort, then compile of the same document: second spawn only after `done`; another document spawns immediately | lock released on abort; global instead of per-document lock |
| P6 | signal requested from a microtask after another child's exit: deferred to a timer and re-checked | synchronous signalling |
| P7 | Windows: taskkill never exits; leader alive at deadline gives `possible-leftover`; leader exit + taskkill exit gives `gone`; no taskkill after leader exit | taskkill after exit; false success; waiting on `close` |
| P8 | decision function (I2/I3): property test over random state, stamp and FDB (truncated, garbage, missing, old version) | any path returning `none` on invalid input; any "skip" |
| P9 | stamp fields (I16): table-driven | dropping any stamp field |
| P10 | FDB audit (G3/G4) on committed real latexmk FDBs (G1/G3 outputs) | wrong comparison (`>` vs `≥`), ignoring the from-rule, ignoring `(generated)` |

### 6.3 Real-process POSIX tests (sh only, Linux and macOS CI)

| ID | Test | Kills mutation |
| --- | --- | --- |
| R1 | job exits 7 leaving a TERM-ignoring grandchild (`sleep 30`) holding stdout: status `7`, grandchild PID gone ≤ 200 ms after status, `close` observed. The test has a 2 s bound, so skipping cleanup fails it rather than waiting 30 s. | skip release/group kill; wait for natural exit |
| R2 | release at 200 ms of a long job: all members gone ≤ 100 ms | watcher not reading the dup'd stdin (`/dev/null` bug, reproduced in the spike) |
| R3 | helper Node process starts an anchor and is SIGKILLed: group gone ≤ 500 ms | anchor without parent-death handling |
| R4 | job SIGTERMs its own group: anchor reports `143` and stays the leader | anchor without `trap ''` |

### 6.4 Mutation checklist for the implementation round

Each listed mutation must fail at least one test above. The implementer reports the table. Additional mutations not tied to a single test:

- drop `$user_deleted_file_treated_as_changed` (F1);
- drop `INDEXSTYLE` (F4);
- drop the subdir mirror (F1, F7);
- drop G3 audit (F9);
- drop G4 audit (F10);
- drop "failed gives `-g`" (F11);
- drop "incomplete gives `-g`" (F12);
- serve from the work dir (I6 test);
- publish before the row commit (model test);
- hash only the PDF and not synctex (I5 test with a synctex-only change).

---

## 7. Simplicity

Non-blank line counts at `dd6c520afb`:

| Delete or replace | Lines today | Replacement |
| --- | --- | --- |
| `compiler.ts:402-717` (process-tree termination, Windows + POSIX escalation) | 285 | anchor supervisor ~150 (incl. Windows taskkill) |
| `compiler.ts:786-1226` (recorder collection, kpsewhich, distribution roots, FDB validation) | 407 | FDB audit (G3/G4) ~70 |
| `compiler.ts:1227-1487` (`compileLatex`) | 232 | `startLatexmk` ~150 |
| `ManuscriptService.ts:154-551` (manifest schema, stat stamps, canonical resolution, config hash, manifest build and freshness, fresh build key) | 363 | work-dir stamp/state/publish module ~200 (moves to `@papilot/latex`) |
| `ManuscriptService.ts:1647-1930` (`tryStartPending`: cache check, pre-build manifest, outline snapshot) | 266 | ~120 |
| `ManuscriptService.ts:2002-2427` (`runner_exited`/`runner_postprocessed`: manifest compare, post-processing fork) | 410 | ~230 (classify, publish, problems) |
| ensure retry, generation map, trash scan | ~90 | ~30 |

**Target: compiler.ts + ManuscriptService.ts + the new work-dir/supervisor modules ≤ 3,500 lines, against 4,663 today (−25%).** compiler.ts drops to about 600–650 and ManuscriptService.ts to about 2,450. About 480 lines of ManuscriptService.ts are SyncTeX, anchors and snapshot code outside this scope. Splitting them into their own module is a sensible follow-up but isn't part of this redesign.

Tests shrink as well. The ~1,000 lines of recorder, FDB and kpsewhich tests in `compiler.test.ts` are replaced by the fixtures in §6.1 and the property tests in §6.2. The committed FDB fixtures become audit inputs only.

---

## 8. Open questions

Only questions that change the design are listed.

1. **Shadow audit (G4): ship in Phase 1?** It closes two reproduced stale-PDF flows (a local `.sty` patch; adding `fig.pdf` beside `fig.png`). It's the most heuristic addition (~25 lines, two TeX lookup rules, mtime-gated). **Recommendation: ship it**, since requirement 1 outranks the small heuristic cost. Search-path shadowing outside the doc dir stays a documented residual.
2. **Always `-g` after a failed run (G5)?** This costs documents with persistent errors their 0.15 s hit; every compile reruns all rules once, about 1.7 s on the thesis. The alternative is "`-g` once per failure", which reintroduces sticky failures after environmental fixes. **Recommendation: always `-g`**, consistent with today's and 0.15's "only clean builds are reused".
3. **Windows Job Object helper: Phase 1 or later?** Without it, descendants orphaned on Windows can survive an abort, which gets reported and not hidden. **Recommendation: later**, gated on Windows CI, using the existing `native/` build infrastructure. Phase 1 ships taskkill-while-held plus leftover reporting.
4. **Migration: forward-only `004` or squash before first release?** **Recommendation: forward-only `004`.** It's safe for integrator dev databases. Squash when the Papilot schema first ships, if desired.
5. **If T3 ever permits project ID reuse** (it doesn't today), `ProjectLifecycleListener.onProjectDeleted` must carry an incarnation token (e.g. `createdAt`), and Papilot rows would record it. **Recommendation:** keep the host test (I13) that fails loudly if that invariant changes; don't build for it now.

---

## 9. Non-contested areas

This is a static review of the rest of the branch. Nothing was run; spot-checks were done where noted.

**Sound** (earlier fixes still hold):

- **Annotations** (`AnnotationService.ts`): `BEGIN IMMEDIATE` read-modify-write, clears via `RETURNING`, whole-patch validation, single-transaction project cleanup.
- **`ManuscriptEvents`:** bounded per-subscriber queues, progress dropped first, resync marker on overflow, terminal events never silently lost.
- **Artifact routes:** auth before lookup, correct ranges, 64 KB streaming.
- **Server integration:** inventory failure deletes nothing; the delete hook surfaces errors.
- **Licensing:** latex and contracts MIT notices; `synctex.wasm.LICENSE` ships with dist, CLI and SEA.

**Needs attention:**

1. **Medium: `NormalizedRect` and SyncTeX `x`/`y` accept non-finite numbers** (`contracts/src/compile.ts:4-9`, spot-checked: plain `Schema.Number`). The value is stored with `JSON.stringify` (NaN becomes `null`) and then fails to decode for the whole project, breaking `annotations.list`, `manuscript.get` and `subscribe`. Use `Schema.Finite` with 0..1 bounds.
2. **Medium: scope mismatch** (spot-checked). `annotations.list` requires `orchestration:read` (`scopes.ts:75`), but the same annotations come through `manuscript.get`/`subscribe` under `filesystem:read` (`scopes.ts:64-65`). Also, `manuscript.problems`/`log` (`orchestration:read`) expose source-derived text, and the HTTP PDF/SyncTeX routes use `orchestration:read` while the SyncTeX RPCs need `filesystem:read`.
3. **Medium: snapshot vs deltas.** The snapshot is filtered to one document (`ManuscriptService.ts:2698-2701`, spot-checked), but `annotations_replaced` events carry the whole project. Clients would show other documents' notes after a delta.
4. **Medium: synchronous work on the server thread outside the compile path:**
   - `withSynctexIndex` re-reads and re-parses SyncTeX per call, three times per `captureAnchor`;
   - the outline is rebuilt synchronously per snapshot, with an unmemoized include walk;
   - `readPdfPageSizes` inflates without `maxOutputLength`;
   - `listRepositoryDocuments` walks without a bound.
   The compile-path items go away with this redesign (I15). The rest should move to async or cached work in the implementation round, or be filed separately.
5. **Low:**
   - `notifyProjectCreated` runs the synchronous `inspectPaper` walk inside T3's `create`; it should run in the background;
   - `PapilotSettingsService.updateSettings` reads and writes without a transaction;
   - two scope registries (`rpcScopes` is never reached for Papilot);
   - the docs in `phase1-backend-api.md:85,87` are out of date.
6. **Dead code:**
   - `latex/src/bib.ts` (1,012 lines; a diverged copy of `library/bib.ts`);
   - most of `notes.ts`;
   - `parseSynctex`;
   - `sourceExcerpt`, which has no path check and is a hazard if reused;
   - several unused contract exports.
7. **Compile-adjacent bug, also present on the current branch:** `\include{subdir/file}` fails under `-file-line-error` (G6, spike A1). The fix is part of this design.

---

## Appendix: spike reproduction

The spikes ran in a scratch directory outside the repo; none are committed.

- `lib.sh` wraps latexmk with the production flags.
- Projects:
  - **A:** plain + `\include` + image symlinks;
  - **B:** BibTeX;
  - **C:** Biber;
  - **D:** makeindex with `.latexmkrc`;
  - **E:** glossaries with the TeX Live example `glossaries_latexmkrc`;
  - **F:** LuaLaTeX;
  - **G:** mid-run edits, using a `\pdfelapsedtime` busy-wait;
  - **H:** shadowing;
  - **I:** kill mid-run;
  - **K:** `alias/..` and an external input;
  - **T:** the thesis from `gen.py`.
- Anchor experiments are `anchor-test.mjs`, `anchor-latexmk.mjs`, `inline.mjs` and `hit.mjs`, against the script in §2.1.

The key behaviours can be reproduced in under a minute each, using the commands embedded in the tables above:

- A7: delete image, then "up-to-date";
- D3: `.ist` edit, then "up-to-date";
- G1: discovery-run edit, then stale;
- H2/H3: shadowing, then "up-to-date";
- A1: `\include` subdir under `-file-line-error`.

The first anchor draft blocked in `wait` and couldn't be aborted. That is the reason the watcher member exists and why R2 is in the suite.
