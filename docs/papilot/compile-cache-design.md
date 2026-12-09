# Compile cache, process supervision and project lifecycle: Phase 1 redesign

Status: **revision 3, for design review.**

| Revision | Commit       | Review outcome                      |
| -------- | ------------ | ----------------------------------- |
| 1        | `8d2ae6f193` | "needs revision" (§5.3)             |
| 2        | `8de2e323c0` | "needs revision, converging" (§5.4) |

This revision folds in the maintainer's scope decisions D1–D6 and deletes the mechanisms they make unnecessary. No production code is changed by this document.

Branch `papilot/phase1-backend-v2`, based on `dd6c520afb`. Scope: the compile build cache, compile process supervision, and project ensure/delete races in `papilot/packages/latex/src/compiler.ts` and `papilot/server/src/services/ManuscriptService.ts`. Every scenario in the review history is an acceptance case (§5).

Measurement environment: latexmk 4.87, TeX Live 2026 / MacTeX, macOS 26, APFS, Node 26.14.0. Production flags: `-norc [-r rc] -pdf|-lualatex|-xelatex -outdir=… -jobname=… -recorder -synctex=1 -interaction=nonstopmode -no-shell-escape -f -file-line-error ./main.tex`.

Labels used throughout:

- `A1`…`K4`: revision-1 spikes;
- `S1`…`S16`: revision-2 and revision-3 spikes;
- `R1`…`R8`: the reviewer's reproductions of revision 1;
- `B1`…`B3`: the reviewer's blockers against revision 2.

## 0. Decision summary

1. **Standard.** Papilot rebuilds whenever a real dependency changes and never serves a stale result as current. It may rarely rebuild when nothing relevant changed, for example when a new file appears inside a search root. An unnecessary rebuild is acceptable; a stale result is not.
2. **Frozen input snapshot (D1).** Every build runs against `gen/<id>/src/`, a clone of the project tree taken when the build starts. The lookup namespace is fixed by construction.
   - A result is exact for its snapshot.
   - It is **current** when the live tree still matches the snapshot on everything the build depended on.
   - An edit after the snapshot is simply a new compile.

   On APFS a whole-directory `clonefile(2)` takes 1.5 ms for the thesis and 64 ms for 8,902 entries. Per-file copy costs about 0.1 ms per entry (S11).

3. **Reuse criterion:** the last clean result is reused when its stamp is unchanged, every recorded dependency has the same content hash and mtime, every recorded absence is still absent, and the set of path names under its search roots is unchanged. The same check, run right after a build against that build's own manifest, decides `current: true` versus an immediate recompile.
4. **Seeds.** Builds after the first reuse the aux state of the last clean generation (seeded `latexmk -g`, measured on the thesis: about 1.7 s for a section edit against 6.5–6.9 s cold).
   - **Hygiene (D2):** if the run read any seed-carried file it didn't rewrite, the result is discarded and rebuilt from empty. On the thesis it flagged nothing in 26 seed reads; it caught the reviewer's leftover `oldflag.tex` (S12, S13).
5. **Dependency state is (content hash, mtime) (D3).**
   - The TeX installation identity is part of the stamp. It comes from one cached `kpsewhich` probe per engine, which yields the expanded trees including missing ones. The stamp then covers `ls-R`, `texmf.cnf`, the TeX Live package database, helper binaries and font directories.
   - A kpathsea database inside the project means always-rebuild.
6. **Opaque recipes build cold (D4).** These mean always-rebuild in an empty generation built from the snapshot: any project latexmkrc, a remote biber data source, shell escape, or a project-local kpathsea database. The result is still exact for the snapshot, so it can be `current: true`; it is just never reused. No "unverifiable" state remains.
7. **Writers (D5).** Users aren't adversarial, and shell escape is off. A generation can seed only if two conditions held when its run finished: the anchor was reaped, and `kill(-pgid, 0)` returned ESRCH, meaning the group is empty. Deliberate `setsid` escapees are out of scope. Cancellation still replies immediately.
8. **Lifecycle (D6).** Papilot's SQLite file is separate from T3's, so a single shared transaction is impossible. The equivalent is a small host API that runs a Papilot write under T3's own per-project command lock, after checking that the project is live and the root unchanged. T3's delete and root change commit under that same lock. This replaces revision 2's tombstone table.
9. **Publication.** Stage, hash the staged bytes, install by idempotent rename, then commit under the lease. Artifacts are pinned while they're being read, and expired URLs answer 410 with the current keys. SyncTeX maps `<gen>/src/` back to the project and keeps working after its generation is retired.
10. **Size:** about 4,050 physical lines against 4,663 today (−13%), an estimate (§7).

---

## 1. Compile cache

### 1.1 Standard

User value, in order:

1. **Never a stale result presented as current.**
2. **Edits cost what they require.** A changed chapter reruns from converged aux state, not from a cold build.
3. **Unchanged projects compile almost instantly**, including after a restart.
4. **Editing unrelated files doesn't rebuild.**

A **real dependency** is any file a build tool read or looked up, the compile configuration, or the TeX installation. Papilot rebuilds whenever one changes. It may rarely rebuild unnecessarily: a new file inside a search root (§1.4) always rebuilds once.

### 1.2 How the model got here

The current branch tries to _prove_ a previous PDF reusable by parsing recorder files with its own path logic and a kpsewhich distribution exemption, fingerprinting by `(size, mtime)`. Fifteen review rounds each found a hole in that proof. Every edit is also a cold build, because build directories are keyed by a pre-build tree hash (`ManuscriptService.ts:1793-1794`).

| Revision | Model                                                                                   | What review found                                                                                                                                                                                                                                                     | Fixed in revision 3 by                                                                                          |
| -------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 1        | latexmk's "nothing to do" is the hit; one mutable work dir                              | R1: edits during a run published stale. R2: absent-file lookups. R3: partial state after a kill; no provenance. R4: `(size, mtime)`-hidden edits; opaque rules. R5: hash/copy race; stable path. R6: anchor exit ≠ group gone. R7: lifecycle. R8: recorder tampering. | §1.4 criterion, §1.5 snapshot, §1.6 seeds, §1.11 publication, §2, §3                                            |
| 2        | Papilot criterion; immutable seeded generations; pre/post validation of the _live_ tree | B1: a lookup target created and removed mid-build, never recorded, gave NO against a clean YES. B2: a leftover `oldflag.tex` in the seed gave OLD against a cold CLEAN. B3: `\pdffilemoddate` ignores content-only state. Also opaque recipes, writers, lifecycle.    | D1 snapshot (§1.5), D2 hygiene (§1.6), D3 mtime and installation identity (§1.7), D4 (§1.8), D5 (§2.4), D6 (§3) |

Revision 3 deletes from revision 2:

- the pre-run live snapshot and racy pre-hashing (validation steps V1–V6);
- the `.ilg` style parsing;
- the latexmk effective-config report;
- the "unverifiable" state;
- the tombstone table.

### 1.3 Options

| Option                                             | Edit unrelated file | Absent lookups                                                               | Mid-build edits   | Verdict                        |
| -------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------- | ----------------- | ------------------------------ |
| (a) hash the whole workspace                       | rebuild             | ✓                                                                            | needs freezing    | rejected: breaks requirement 4 |
| (b) latexmk verdict, stable dir (revision 1)       | hit                 | ✗ (R2)                                                                       | ✗ (R1)            | rejected on evidence           |
| (c) record failed lookups                          | hit                 | partial: kpathsea debug output only, blind to biber, Perl and direct `fopen` | needs freezing    | rejected                       |
| (d) revision 2: criterion + validate the live tree | hit                 | ✓ under roots                                                                | ✗ (B1)            | superseded                     |
| **(e) criterion + frozen snapshot**                | **hit**             | ✓ under roots                                                                | ✓ by construction | **chosen**                     |

### 1.4 Reuse criterion C

The last clean result for a document is reused exactly when all of these hold. Anything Papilot can't establish counts as a change.

1. **C1:** the **compile stamp** is unchanged (§1.7);
2. **C2:** every path in the **recorded dependency set D** has the same `(sha256, mtimeNs)`, and every **recorded absence** is still absent;
3. **C3:** the **tree shape** of every **search root** is unchanged.

The terms:

- **D** is the union of every source of every rule in the run's FDB, which covers TeX's `-recorder` (including LuaTeX `io.open`, S8) and latexmk's bibtex/biber log parsing. Files generated in the generation are excluded. For **every** engine, D also includes the font files inside the snapshot: `.otf .ttf .ttc .otc .pfb .pfa .afm .tfm .vf .enc .map`. XeTeX doesn't record OpenType fonts it loads, even by file name (S14).

  Paths inside `gen/<id>/src/` are stored relative to the project root. Other paths are stored as recorded and resolved by the OS. There are no exemptions: distribution files are hashed like any input.

- **Recorded absences** are the files latexmk lists as missing.
- **Search roots** are:
  - the project tree;
  - for the active engine, the kpathsea trees that are searched on disk, whether or not they exist yet (`TEXMFHOME`, `TEXMFVAR`, `TEXMFCONFIG`);
  - user directories in kpathsea path variables;
  - for XeTeX and LuaTeX, the system font directories (`OSFONTDIR` and the platform font dirs).

  Trees indexed by `ls-R` (`!!` in `TEXMF`) are covered by the stamp instead.

- **Tree shape** is the sorted list of `(relative path, type, symlink target)` under a root. It records names only. Excluded:
  - VCS metadata directories `.git`, `.hg`, `.svn` and `.jj`;
  - editor and OS scratch names: `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*~`, `.#*`, `#*#`, `.*.sw?`, `4913`, `*___jb_tmp___`, `*___jb_old___`, `.~lock.*#`.

  A file read by TeX is in D regardless of these exclusions.

The **state cache** decides when a hash must be recomputed. Each D entry stores `{mtimeNs, sha256}` plus the full stat `(dev, ino, size, ctimeNs, mode)` as a cache key.

- If the stat is unchanged, the cached hash stands.
- Otherwise Papilot rehashes.
- An entry whose mtime or ctime was within 2 s of the snapshot is _racy_ and is always rehashed, as git does for racily clean entries.
- ctime can't be set by `touch` (S7).
- A `touch` that changes mtime alone counts as a change (D3), which makes `\pdffilemoddate` correct (B3).

### 1.5 The frozen snapshot (D1)

```
<stateDir>/papilot/builds/<projectId>/docs/<docKey>/
  gen/<genId>/src/      snapshot of the project tree, taken at build start
  gen/<genId>/out/      latexmk -outdir. Read-only once the generation can seed.
  artifacts/<K>/        immutable main.pdf + main.synctex.gz. K = sha256 of the staged bytes.
  logs/<runId>.log      one per run, bounded
```

`genId` is 32 random hex characters and never reused.

**Taking the snapshot.**

1. **Live walk W.** Walk the project root: names plus lstat. This feeds the hit check (C3 and the state cache) and the bound.
2. **Clone the project root into `gen/<id>/src/`**, preserving mtimes:
   - **macOS, same APFS volume:** whole-directory `clonefile(2)`. That's 1.5–1.9 ms for the thesis (274 entries) and 58–71 ms for 8,902 entries (S11). Node has no binding for it (§8).
   - **Linux:** per-file reflink (`COPYFILE_FICLONE`) on btrfs/XFS, otherwise a copy.
   - **Windows:** a copy.
   - **Per-file fallback cost:** Node `fs.cp` takes 63–174 ms for the thesis and 1.0–2.1 s for 8,902 entries on this machine (S11). ext4 and NTFS weren't measurable here (no Linux or Windows host), so CI must measure them.
   - **Cross-volume:** a `stateDir` on a different volume from the project also forces a copy. S11 measured 141 s for 8,903 entries from a heavily loaded disk image, which is the worst case.
3. **VCS metadata directories are symlinked to the live directory, not copied.** They can be huge and change constantly. Reads through them, such as `gitinfo2` reading `.git/gitHeadInfo.gin`, are live reads checked like external inputs (§1.10).
4. **Symlinks** are copied verbatim. A relative symlink whose target escapes the project root is rewritten to its absolute live target, so it still resolves.
5. **Bound:** 50,000 entries. Above it, the compile fails with an actionable error, for example "open the paper directory as its own project". No partial snapshot is ever taken (§8).

**Running against the snapshot.**

- latexmk runs with cwd `gen/<id>/src/<docdir>` and `-outdir=gen/<id>/out`.
- FDB source paths for project files are relative: 241 of them, and none points into `src/` absolutely (S12). Only out-dir paths embed the generation path.
- SyncTeX records `Input:…/gen/<id>/src/./main.tex` (S12). Papilot maps the `<gen>/src/` prefix back to the project root for SyncTeX, problems and logs.
- **Consequence:** a relative path that climbs above the project root (`\input{../../x}`) resolves inside the generation and fails loudly. Absolute paths and `TEXINPUTS` still work (§8).

**Why it closes B1.** TeX can only see the snapshot. A lookup target created and removed during the build doesn't exist for this build. The result is exactly a clean build of the snapshot. The post-run check (§1.10) then decides whether the snapshot still matches the live tree.

### 1.6 Seeds and hygiene (D2)

A **clean generation** can seed the next build. It needs all of:

- exit success with no TeX errors;
- coverage `exact`;
- hygiene passed;
- anchor reaped and process group empty (D5, §2.4);
- the FDB and `.fls` digests recorded in its manifest.

At most one clean generation per document is kept, read-only (S6: writes into a read-only seed fail instead of corrupting it).

**Seeding a new generation:**

1. Verify that the clean generation's `main.fdb_latexmk` and `main.fls` match the digests stored in its manifest (R8).
2. Clone its `out/` to the new `out/`, make the clone writable, rewrite the old generation path to the new one in `main.fdb_latexmk` (same length), and verify that no occurrence remains and that the FDB strict-parses.
   - The rewrite is required: without it, latexmk **ran bibtex and makeindex against the seed's paths and modified the seed** (S4).
3. Delete `main.fls`, `main.log`, `main.pdf`, `main.synctex.gz`, `*.blg` and `*.ilg` from the clone. `-g` always runs the engine, so **any PDF present after the run was written by this run** (provenance, R3).

Any failure gives an empty `out/`, a cold build. So does a user "Force rebuild".

**Hygiene rule (D2).** After a seeded run, Papilot checks every out-dir file the run read: final `.fls` `INPUT`s plus FDB sources. If a file still has its post-seed `(ino, ctimeNs)`, the run read seed bytes it didn't write. Papilot then discards the result and rebuilds in an empty generation from the same snapshot.

- Under `-g` every rule runs, so legitimate cross-run files (`aux`, `toc`, `lof`, `out`, `bbl`, `ind`, included-chapter `aux`) are always rewritten.
- Evidence: on the thesis, 26 seed reads, none flagged (S12).
- The reviewer's producer-removal case: a seeded run gives OLD, a cold build gives CLEAN, and hygiene flags exactly `oldflag.tex` (S13).

### 1.7 Compile stamp and installation identity (D3)

The stamp is sha256 over a canonical JSON of the fields below. A mismatch means no hit, and the next build seeds nothing.

| Field                                                                                                                                                                      | Source                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Papilot versions (layout, argv template); engine; compiler; `haltOnError`; `allowShellEscape`; document relative path; host `workspaceRoot` string; canonical project root | config and host                                                                                                                                                                                                            |
| latexmkrc path and sha256                                                                                                                                                  | project (any rc also means always-rebuild, §1.8)                                                                                                                                                                           |
| helper identities, including the defaults latexmk invokes: `latexmk`, `perl`, the engine (`pdflatex`/`lualatex`/`xelatex`), `bibtex`, `biber`, `makeindex`, `xdvipdfmx`    | PATH lookup in Node, no subprocess: `realpath, size, mtimeNs, ctimeNs`, or `absent`                                                                                                                                        |
| expanded trees for the engine                                                                                                                                              | one `kpsewhich -engine=<e> -progname=<fmt> -expand-var='$TEXMFHOME\|$TEXMFVAR\|$TEXMFCONFIG\|$TEXMFLOCAL\|$TEXMFDIST\|$TEXMFSYSVAR\|$TEXMFSYSCONFIG' -show-path=tex -show-path=bib` plus `-a texmf.cnf`: about 70 ms (S15) |
| for each `!!` tree: sha256 of its `ls-R`, or `missing`                                                                                                                     | stat-cached                                                                                                                                                                                                                |
| each `texmf.cnf` found: sha256; fontconfig `fonts.conf` when present                                                                                                       | stat-cached                                                                                                                                                                                                                |
| TeX Live package database `tlpkg/texlive.tlpdb` (rewritten by every `tlmgr` change): sha256                                                                                | located from the engine path                                                                                                                                                                                               |
| kpathsea environment variables (raw)                                                                                                                                       | process env                                                                                                                                                                                                                |

**Probe discipline.** The previous rounds' kpsewhich failures came from using it to _exempt_ inputs. Here its output only feeds the stamp.

- **Cache:** the result is cached by `(engine identity, kpathsea env, stat of every texmf.cnf location)`.
- **Validation:** it's validated strictly. Every requested variable must expand, and every root must be either a directory or `missing`. A regular file isn't accepted as a tree (latest review, LOW).
- **Failures:** it has a hard timeout. Failed or partial probes are never cached; a failure means no hit and a cold build.
- **On-disk trees** from the probe are search roots for C3, missing ones included (initially missing roots).
- **Project-local kpathsea database:** an `ls-R` or `texmf.cnf` inside the project means always-rebuild.

Not in the stamp: the date, the `PATH` string, project files.

### 1.8 Coverage per engine and helper (D4)

| Reader                                                                                                                                                      | How reads reach D                                                                               | Coverage                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------ |
| pdfTeX, XeTeX, LuaTeX: TeX-level opens                                                                                                                      | `-recorder` → FDB                                                                               | exact                                      |
| LuaTeX `io.open`                                                                                                                                            | `luatex-core.lua` → `kpse.record_input_file` (S8)                                               | exact. Other Lua file APIs are a residual. |
| bibtex, bibtex8, bibtexu; biber with local data, `.bbx`/`.cbx`/`.dbx`                                                                                       | latexmk `.blg`/`.bcf` parsing → FDB                                                             | exact                                      |
| makeindex, default style                                                                                                                                    | FDB (`.idx`)                                                                                    | exact                                      |
| XeTeX via `xdvipdfmx`                                                                                                                                       | images recorded by XeTeX (S14); fonts by the snapshot font rule; distribution maps by the stamp | exact (S14)                                |
| any project latexmkrc (configured or detected and enabled), which includes custom deps, hooks, other helper programs, `-s style.ist` and glossaries recipes | unknown                                                                                         | **always-rebuild**                         |
| biber with an `http(s)://` data source (detected in the `.bcf`)                                                                                             | unknown                                                                                         | **always-rebuild**                         |
| shell escape enabled                                                                                                                                        | unknown                                                                                         | **always-rebuild**                         |
| `ls-R` or `texmf.cnf` inside the project                                                                                                                    | —                                                                                               | **always-rebuild**                         |
| PhiTeX                                                                                                                                                      | no database                                                                                     | **always-rebuild**                         |

**Always-rebuild** means every compile builds in an empty `out/` from a fresh snapshot. A cold build costs about 6.5–6.9 s on the thesis and about 1 s on small papers. The result is exact for its snapshot, so the post-run check can mark it `current: true`, but it's never reused or used as a seed. `INDEXSTYLE=<snapshot doc dir>:` is set for every build, so `-s style.ist` from an rc still resolves despite latexmk `cd`-ing into the out dir (D3 in revision 1).

### 1.9 Compile flow

One actor job per `(project, document)`:

1. **Hit check.**
   1. Compute the stamp (cached probe, about 10 stats).
   2. Run the live walk W of the search roots.
   3. If the latest clean result has coverage `exact` and C holds, reply with its artifact. No snapshot and no TeX. About 6–7 ms on the thesis (S9).
2. **Snapshot** the project into `gen/<new>/src/` (§1.5).
3. **Seed** `out/` from the clean generation if the stamp matches and coverage is exact; otherwise start empty (§1.6). Mirror the source subdirectories into `out/`, because latexmk's own creation doesn't work under `-file-line-error` (A1).
4. **Run** `latexmk -g` under the anchor (§2).
5. **Classify the exit:** clean; with errors (`-f` and a PDF exists); or failed (no PDF).
6. **Hygiene** (seeded runs only). On failure, go back to step 3 with an empty `out/` and the **same** snapshot.
7. **Manifest.** Parse the FDB strictly into D. Compute each entry's state from the **snapshot copy**, which is what TeX read, using W's stat as the cache key. If recorder parsing fails, the compile fails with an internal error: no result is presented and nothing is reused.
8. **Post-run check** (§1.10).
9. **Publish** (§1.11). Mark the generation able to seed if it qualifies (§1.6). Retire the previous clean generation and abandoned ones once their supervisors are released.

### 1.10 Post-run check, retries and keys

Right after a build, Papilot evaluates C against **that build's own manifest** on the live tree: C1, C2 and C3. For dependencies outside the snapshot (distribution, absolute paths, linked VCS directories, `TEXMFHOME`), which are read live, it adds one condition: each must be stat-identical to its pre-run stat if known, or have ctime < `t_snapshot − 2 s`. This is the only remnant of revision 2's validation.

- **The check passes:** publish `current: true`.
- **The check fails:** something the build depended on changed after the snapshot. Recompile immediately with a new snapshot, up to 3 builds per request. After that, publish the last one with `current: false` and `staleReason: "inputs-changed"`.

The build row keeps two keys:

- **`current_key`**: the newest result published `current: true`;
- **`latest_key`**, with `latest_current` and `stale_reason`: the newest published result.

| Surface                                            | Behaviour                                                                                                 |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| compile reply                                      | the latest result with `current`                                                                          |
| `manuscript.get` / `subscribe` snapshot and events | both keys and `current`                                                                                   |
| HTTP `…/latest` artifact route                     | serves `latest_key` with a `Papilot-Build-Current: true\|false` header; `?current=1` serves `current_key` |

**No client renders manuscripts yet:** `papilot/web` and `papilot/mobile` only register branding, flags and translations. Phase 1 therefore guarantees `current: false` can't be displayed silently at the API: the field is required in `@papilot/contracts` and repeated as a response header. The first viewer must render a "may be out of date" banner; that's recorded as an acceptance criterion in `phase1-backend-api.md`. Test P16 checks all five surfaces together: reply, snapshot, subscription events, the `latest` route and the `?current=1` route.

### 1.11 Publication and artifacts

1. **Stage:** clone-copy the PDF and SyncTeX into `artifacts/.staging-<uuid>/`, then fsync. **Hash the staged files** to get `K = sha256(pdf ‖ 0x00 ‖ synctex.gz)`. The served bytes always hash to K (R5).
   - K is not stable across generations: pdfTeX's `/ID` and SyncTeX's paths include the generation path. Deduplication isn't a goal; the identity of served bytes is.
2. **Install:** rename the staging dir to `artifacts/<K>/`. If that exists, adopt it; only complete staging dirs are ever renamed.
3. **Write** `logs/<runId>.log`. Identical bytes can come with different diagnostics.
4. **Commit under the host lease** (§3.2). The commit requires that:
   - the job is still the document's current job;
   - the project is live with the run's root.

   Then, in one Papilot transaction, update the row: keys, `current`, status, problems, stamp, root, `src` prefix, log path and, for clean generations, the manifest.

5. **Crash between install and commit:** an unreferenced artifact remains. A later identical build adopts it, or startup GC removes it.

**Pinning.** An artifact stays pinned while an HTTP stream or SyncTeX query on it is open. Pinning is an in-memory refcount per key, and pruning skips pinned keys and retries later.

**Expired URLs.** A request for a pruned key returns `410 Gone` with `{ latestKey, currentKey, current }`, and clients reload the snapshot.

**SyncTeX.** Lookups read `artifacts/<K>/main.synctex.gz` and map paths with the row's stored `src` prefix, so they keep working after the generation is retired (F26).

**Retention per document:** one clean generation, plus in-flight ones; artifacts for `current_key` and `latest_key` plus one more; the last 5 logs.

### 1.12 Cost on a thesis-sized project

The fixture (`gen.py`) has 201 `.tex` files (20 `\include`d chapters × 9 `\input`s), 50 PNGs of ~1 MB, a 300-entry `.bib` with natbib, makeindex and hyperref. That's 274 entries and 51 MB.

| Operation                                                                  | Time                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| hit check, nothing changed: walk + stat of D's 322 paths + stamp stats     | **≈ 6–7 ms** (walk 4.2 ms, D stat ≈ 1 ms, S9)                                   |
| hit check after a probe cache miss                                         | + ≈ 70 ms per engine (S15)                                                      |
| snapshot: APFS directory clone / per-file clone / Node `fs.cp` / full copy | 1.5–1.9 ms / 36–38 ms / 63–174 ms / 70–123 ms (S11)                             |
| snapshot of an 8,902-entry tree: directory clone / per-file                | 58–71 ms / 1.0–2.1 s (S11)                                                      |
| seeded `-g` section edit                                                   | 1.66–1.75 s (S5, S10); review measured 1.10 s forced against 0.96 s incremental |
| seeded `-g` `.bib` edit / forced with no change                            | 2.17 s / 1.64 s (S3, S5)                                                        |
| cold build (first build, always-rebuild, hygiene fallback)                 | 6.5–6.9 s (S1)                                                                  |
| first manifest: sha256 of all of D (53 MB)                                 | 23–49 ms (S9)                                                                   |
| staging hash, 49 MB                                                        | ≈ 37 ms                                                                         |
| current branch, any change                                                 | cold, 6.5–6.9 s                                                                 |

### 1.13 Invalidation rules

| Event                                                                                                                                                                          | Detected by    | Action                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | ------------------------------------------------------------------- |
| content or mtime change to a file in D: project, absolute path, `TEXMFHOME`, distribution                                                                                      | C2             | seeded `-g`                                                         |
| file in D deleted; a recorded-absent file created                                                                                                                              | C2             | seeded `-g`; the old PDF is never republished (provenance)          |
| any add, remove or rename under a search root. Includes `\IfFileExists` targets, `\graphicspath` order, local `.sty` shadowing, and creating a previously missing `TEXMFHOME`. | C3             | seeded `-g`                                                         |
| change after the snapshot, during the build                                                                                                                                    | post-run check | immediate recompile; `current: false` after 3 builds                |
| stamp change: config, rc, helper binaries, expanded trees, `ls-R`, `texmf.cnf`, TeX Live database, env, root                                                                   | C1             | empty generation                                                    |
| seed file read but not rewritten                                                                                                                                               | hygiene        | rebuild empty from the same snapshot                                |
| errors, failure, kill, hygiene failure, non-empty group                                                                                                                        | not clean      | next build seeds from the last clean generation                     |
| seed digest mismatch or `.fls` missing                                                                                                                                         | seeding        | empty generation. Reuse is unaffected, because C uses the manifest. |
| opaque coverage (§1.8)                                                                                                                                                         | manifest       | empty generation on every compile                                   |
| user "Force rebuild"                                                                                                                                                           | request flag   | empty generation                                                    |

### 1.14 Persisted state and migration

- **`manuscript_builds`** (PK `project_id, document`):
  - drop `tree_hash` and `config_hash`;
  - rename `deps_json` to `manifest_json`;
  - add `stamp`, `workspace_root`, `src_prefix`, `clean_gen`, `current_key`, `latest_key`, `latest_current`, `stale_reason` and `log_path`.
- **Migration `004`**, forward-only: apply the schema changes, clear the build rows, and stage legacy build directories to trash. None of 001–003 has shipped (§8).
- **Startup GC** removes unreferenced generations, artifacts and logs, and the directories of projects the host doesn't list.

### 1.15 Behaviour on uncertainty

| Uncertainty                                  | Behaviour                                                         |
| -------------------------------------------- | ----------------------------------------------------------------- |
| stamp, probe, manifest or digests unreadable | no hit; empty generation                                          |
| recorder output doesn't parse after a build  | compile fails with an internal error; nothing presented or reused |
| walk or snapshot over the bound              | compile fails with an actionable error                            |
| live tree keeps changing                     | 3 builds, then `current: false`                                   |
| group not empty at acceptance                | published, but not a seed                                         |
| staging, hash or install fails               | compile fails; the row is unchanged                               |

### 1.16 Residual risks

Force rebuild remains available for all of these.

1. **Absent-file lookups outside the search roots**: absolute paths, and `ls-R` trees whose `ls-R` wasn't regenerated after a manual file copy (kpathsea wouldn't find the file either).
2. **Lookups of names excluded from the tree shape**: VCS metadata and scratch names.
3. **Filesystems without kernel ctime** (FAT, exFAT, some network mounts), and **clock skew** for out-of-snapshot inputs on network mounts.
4. **Lua file APIs other than `io.open`.** Biber's configuration file.
5. **Content changes to system font files that keep their names.** Adding or removing fonts is in C3.
6. **Deliberate `setsid` escapees (D5).** They write only into their own abandoned generation.

---

## 2. Process supervision

### 2.1 Anchor (unchanged)

`/bin/sh -c ANCHOR papilot-anchor <cmd> <args…>`, spawned detached and inline, so there's no asset to package for the SEA build:

```sh
trap '' TERM INT HUP
exec 4<&0
( trap - TERM INT HUP; exec "$@" 3>&- 4<&- ) </dev/null &
job=$!
( while read -r _ <&4; do :; done; kill -KILL 0 ) 3>&- </dev/null &
exec 4<&-
wait "$job"; echo "exit $?" >&3; exec 3>&-
wait
```

**Release** means closing the anchor's stdin: the watcher SIGKILLs the whole group. Parent death closes the pipe the same way. Revision-1 measurements: group gone 13 ms after the status with a TERM-ignoring straggler; 302 ms after a 300 ms release; 711 ms after a 700 ms release of real latexmk + pdflatex; and gone after the Node parent was SIGKILLed.

### 2.2 Signal rules (POSIX)

- **S1.** Papilot signals only `-anchor.pid`, and only while that child is unreaped. An unreaped leader holds its PID and group, so the group can't have been reused.
- **S2.** Signals are sent only from timer callbacks, re-checking S1 first.
- **S3.** No positive-PID signals. No probe ever decides whether to _signal_. The single signal-0 probe in §2.4 gates acceptance only, and errs towards "not accepted".
- **S4.** The watcher kills its own group.
- **S5.** Papilot never signals a group after observing its anchor's exit.
- **S6.** Assumption: libuv is the only reaper of Papilot's children (no `waitpid(-1)` or SIGCHLD reaper in-process; a structural test covers Papilot code).

### 2.3 Release and settlement

- **Release** happens as soon as any of these does: the status line arrives; the run is aborted, times out, is deleted or the server shuts down; or the anchor exits for any reason. After an external kill, the still-living watcher kills the rest (R6).
- **`startLatexmk`** returns `{ result, abort(), outcome }`. `result` rejects **immediately** on abort or timeout, and nothing waits on `close`.
- **Isolation:** each run writes only into its own generation, and published bytes are staged copies. So nothing waits on `outcome`. Cancel and supersede reply at once and the next build starts at once.

### 2.4 Acceptance and the threat model (D5)

**Threat model.** The user isn't adversarial, and shell escape is off. TeX, latexmk and the helpers don't daemonize; latexmk waits for its children. Deliberate `setsid`/`setpgrp` escapees are **out of scope**, documented, and harmless to results (unique generations, staged bytes).

**Acceptance** (eligibility to seed) requires both:

- the anchor was reaped;
- `kill(-pgid, 0)` returns `ESRCH`.

Papilot polls the probe on timers for up to 500 ms, because orphaned zombies are reaped by init/launchd. If the probe still doesn't return ESRCH, the generation is **not** accepted: it publishes normally but never seeds. A reused PGID can only make the probe report "not empty", which is the safe direction. The probe never leads to a signal (S3).

**Outcome report:** `{ status, anchor: exited|signalled|unreaped-at-deadline, fallbackKill, groupEmpty }`. The fallback SIGKILL to `-pgid` is sent once, 1 s after release, and only while the anchor is unreaped (S1/S2). It's for diagnostics only.

### 2.5 POSIX and Windows specifics

**POSIX.** The script uses POSIX `sh` features only: bash in POSIX mode on macOS, dash on Debian/Ubuntu. CI runs the real-process tests on both.

**Windows:**

- latexmk is the leader, spawned with `windowsHide`.
- On abort or timeout, `taskkill /PID <pid> /T /F` runs asynchronously with a 2 s timeout, and only while the leader's handle is held.
- Papilot never runs taskkill after the leader has exited.
- A group probe isn't possible, so acceptance requires leader exit. latexmk waits for its children, which is within D5's threat model.
- `groupEmpty` is reported as unknown.
- A Job Object gives the tree-wide guarantee later (§8).

---

## 3. Project lifecycle (D6)

### 3.1 Facts

- **Separate databases.** Papilot's SQLite file is its own: `PapilotSqlite` is an isolated layer over its own `dbPath` (`papilot/server/src/persistence/PapilotSqlite.ts`), separate from T3's database. **No transaction can span both.**
- **T3's per-project lock.** T3 commits every project command under a per-project lock (`projectLocks.withLock`, `apps/server/src/project/ProjectService.ts:485`). That includes delete and `meta.update`, which can change `workspaceRoot` (`ProjectCommands.ts:213`).
- **The delete hook runs after the lock is released.** It runs once `commit` returns (`ProjectService.ts:911-916`).
- **Project IDs are never reused.** `project.create` rejects an existing row, deleted rows included (`ProjectCommands.ts:166-170`, `ProjectService.ts:425`).

### 3.2 The equivalent serialization point: a host lease

There's one new host API, a small patch to `packages/shared/src/serverExtensions.ts` and `apps/server` that gets recorded in `papilot/UPSTREAM_PATCHES.md`:

```ts
withLiveProject<A, E>(projectId, f: (p: ServerExtensionProject) => Effect<A, E>):
  Effect<Option<A>, E>   // runs f under T3's project lock iff the project row is live; None otherwise
```

How Papilot uses it:

- **Every Papilot write runs `f` = one short Papilot SQLite transaction**, holding the lease. That covers ensure-insert, configure, build commit, and annotation create, update, clear and delete. A structural test checks that writers are reachable only through the lease. No builds, walks or I/O beyond that transaction run under it.
- **Delete.** T3's delete waits for the lease, or the lease sees the project as deleted. A Papilot write therefore commits either before the deletion commits, in which case the hook removes its rows, or not at all. That includes a writer paused just before the hook.
- **Root changes.** The same holds for `meta.update`, so a build commit compares the run's root with the live root under the lock. A result from an old root never becomes current. Reads still compare a row's recorded root with the host's root and report `current: false` on mismatch, for a root that changes after the commit.
- **Deadlock-free.** T3 calls the delete hook outside the lock, and Papilot's hook doesn't take the lease.
- **Crash between T3's commit and the hook:** startup reconciliation deletes the rows of projects the host doesn't list. A failed inventory deletes nothing.

### 3.3 Ensure, delete, annotations

- **Ensure.** Inspection walks the project outside the lease. Then, under the lease:
  - **existing row** whose recorded root equals the live root: return it;
  - **existing row** with a different root: re-inspect once and update;
  - **no row:** insert the inspected config only if the live root equals the root that was inspected; otherwise re-inspect once.

  A second mismatch returns a retryable error. Both the insert path and the existing-row path compare the root.

- **Delete hook** (an actor step):
  1. invalidate the job token;
  2. release the supervisors;
  3. delete the rows;
  4. rename `builds/<projectId>` to trash;
  5. reply;
  6. remove the trash asynchronously and surface errors.
- **Annotations.** `AnnotationService.create:294` and the other annotation writes move their liveness check into the lease.
- **Deleted:** `projectLifecycleGen` (`ManuscriptService.ts:837-845`, `:958`, `:1233-1249`, `:2574`), the ensure retry and identity comparisons (`:1226-1282`), the post-delete trash scan, and revision 2's tombstone table.

---

## 4. Invariants

| #   | Invariant                                                                                                                                    | Enforcement                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| I1  | A build reads only its snapshot, plus out-of-snapshot dependencies, which are checked live.                                                  | **By construction:** cwd in `src/`. **Real fixture** F20.                             |
| I2  | A reply is `current: true` only if C held against an accepted manifest (a hit), or the post-run check passed for the build that produced it. | **By construction:** a single `CurrentResult` constructor. **Property tests** P8/P10. |
| I3  | Every decision is monotone: anything unverifiable means no hit, or a failed compile.                                                         | **Property test** P8                                                                  |
| I4  | Only clean generations (§1.6) seed, and only after digest verification.                                                                      | **By construction:** branded `CleanGeneration`. **Tests** P14, F21.                   |
| I5  | Generation paths are unique and never reused; clean `out/` dirs are read-only; a seeded clone holds no reference to its seed.                | **Structural test**; F18                                                              |
| I6  | A published PDF was written by the run that publishes it.                                                                                    | **By construction:** outputs removed from the clone, `-g`. **Fixture** F1.            |
| I7  | Served bytes hash to their key; pinned artifacts aren't pruned.                                                                              | **Tests** P11, F26                                                                    |
| I8  | Every Papilot write runs under the host lease.                                                                                               | **Structural test**; P12                                                              |
| I9  | POSIX signals follow S1–S5, and probes never lead to signals.                                                                                | **Property test** P1/P2/P6                                                            |
| I10 | The caller settles immediately, and nothing waits on cleanup.                                                                                | **Deterministic test** P3/P5                                                          |
| I11 | Papilot releases the anchor on every exit; acceptance requires a reaped anchor and ESRCH.                                                    | **Tests** P4, P15, R6                                                                 |
| I12 | Server death releases every group.                                                                                                           | **Real-process test** R3                                                              |
| I13 | Every request gets exactly one terminal reply; terminal events equal the snapshot.                                                           | Existing model test                                                                   |
| I14 | No sync filesystem calls in compile, publish or prune.                                                                                       | **Structural test**                                                                   |
| I15 | Every stamp field changes the stamp; a probe failure is never cached.                                                                        | **Tests** P9, P17                                                                     |
| I16 | Opaque coverage is never reused or used as a seed.                                                                                           | **Fixtures** F3b, F4, F5, F16, F24                                                    |
| I17 | `current: false` is never silent at the API.                                                                                                 | **Test** P16                                                                          |

---

## 5. Map of every finding

**Legend:**

- **E:** eliminated by the named design element; the regression test is named.
- **M:** moot because the mechanism is gone.
- **K:** kept as an existing fix in non-contested code (§9).

### 5.1 Review history (messages 3–15, latest review)

| Msg    | #              | Finding                                                                                                                                                                                                | Disposition                                                                  |
| ------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| 3      | 1              | latexmkrc trust                                                                                                                                                                                        | K. Any rc also means always-rebuild (§1.8).                                  |
| 3      | 2–5, 8, 10–17  | SyncTeX symlink; line bounds; option injection; outline scope; supersede race; WASM in SEA; snapshot/subscribe; deletion cleanup; clears; group patch; progress/cancel; doubled prefix; memory bounds  | K. Annotations scope: §9.                                                    |
| 3      | 6              | interrupt releases the semaphore while the process runs                                                                                                                                                | E: unique generations, immediate settle. P5, R2.                             |
| 3      | 7              | Windows kills only the leader                                                                                                                                                                          | E: `taskkill /T` while the handle is held. P7.                               |
| 3      | 9              | stale PDF after `.bib`/figure/class/config edits                                                                                                                                                       | E: C. F2, F8, F13.                                                           |
| 3      | 18             | retention                                                                                                                                                                                              | E: §1.11                                                                     |
| 4      | —              | license notice                                                                                                                                                                                         | K                                                                            |
| 5      | A, B, D–G, I–L | startup data loss; lost annotation edits; unbounded numbers; supersede window; stuck building; progress buffer; swallowed delete errors; license shipping; detected rc re-enabled; cancel-idle success | K                                                                            |
| 5      | C              | dependencies hashed after TeX (mid-build edit)                                                                                                                                                         | E: frozen snapshot plus the post-run check. F9, F20.                         |
| 5      | H              | pruning on cancel                                                                                                                                                                                      | E: abandoned generations retired; GC                                         |
| 6      | 1              | deleted dependency gives a stale PDF                                                                                                                                                                   | E: C2 plus provenance. F1.                                                   |
| 6      | 2–7            | stuck building; concurrent config; `latest` serves the wrong doc; rejection fixtures; memory test; delete hook                                                                                         | K. `latest` semantics: §1.10.                                                |
| 7      | 1              | symlink target / `..fig.png`                                                                                                                                                                           | E: raw paths resolved by the OS; snapshot preserves links. F8.               |
| 7      | 2              | terminal-event races                                                                                                                                                                                   | K                                                                            |
| 8      | 1, 3           | dead actor; acknowledged cancel commits ready                                                                                                                                                          | K. Job token checked at commit.                                              |
| 8      | 2              | live symlink retarget                                                                                                                                                                                  | E: C3 records link targets. F8.                                              |
| 8      | 4              | root change                                                                                                                                                                                            | E: root in the stamp; lease commit check; read-side root check. F8, P12.     |
| 8      | 5              | case-insensitive path                                                                                                                                                                                  | M: no containment logic; F8 on a case-insensitive volume                     |
| 8      | 6              | escalation stops on parent close                                                                                                                                                                       | E: anchor. R1, R3.                                                           |
| 8      | —              | mailbox-only mutations; progress fiber; bounded bus; model determinism                                                                                                                                 | K                                                                            |
| 9      | 1, 4, 5        | shutdown strands replies; terminal overflow; model determinism                                                                                                                                         | K                                                                            |
| 9      | 2              | first-time detection outside the mailbox                                                                                                                                                               | E: ensure under the lease. P12.                                              |
| 9      | 3              | directory-symlink retarget; recorder dedupe                                                                                                                                                            | E: F8                                                                        |
| 9      | —              | Windows settles before taskkill; POSIX PGID reuse                                                                                                                                                      | E: P7; S1/S2 with P2                                                         |
| 10     | 1              | `symlink/..`; external link                                                                                                                                                                            | E: F8                                                                        |
| 10     | 2              | old manifest versions                                                                                                                                                                                  | E: strict, versioned manifest. P8.                                           |
| 10     | 3, 4           | POSIX identity probing; Windows deadline                                                                                                                                                               | E: S1–S5; P1, P2, P7                                                         |
| 10     | 5              | delayed ensure recreates deleted state                                                                                                                                                                 | E: lease. P12.                                                               |
| 10     | 6              | sync FS                                                                                                                                                                                                | E: I14                                                                       |
| 10     | 7              | model payload                                                                                                                                                                                          | K                                                                            |
| 11     | 1, 2           | absolute external input; symlinked root                                                                                                                                                                | E: D entries; canonical root in the stamp. F8.                               |
| 11     | 3              | old deletion removes the replacement's PDF                                                                                                                                                             | M: IDs never reused, unique generations                                      |
| 11     | 4              | Windows kill can't settle                                                                                                                                                                              | E: I10, P7                                                                   |
| 11     | 5              | missing recorder data stays cacheable                                                                                                                                                                  | E: a parse failure fails the compile; never reused. F17, P8.                 |
| 11     | 6              | descendant outlives the leader                                                                                                                                                                         | E: release plus the acceptance probe. R1, P15.                               |
| 11     | 7              | hits hash large assets on the loop                                                                                                                                                                     | E: async hashing cached by full stat. P8.                                    |
| 11     | 8              | model transition                                                                                                                                                                                       | K                                                                            |
| 11     | 9              | drive-relative path                                                                                                                                                                                    | E: snapshot-relative storage; an unresolvable path means always-rebuild. P8. |
| 11     | —              | strict manifest; prune batching; net reduction                                                                                                                                                         | E: P8; K; §7                                                                 |
| 12     | 1              | fractional-time FDB parse drops `.bib`                                                                                                                                                                 | E: strict parser with fixtures. P8.                                          |
| 12     | 2              | distribution exemption drops editable symlinks                                                                                                                                                         | M: no exemptions                                                             |
| 12     | 3              | timeout hangs on pipes                                                                                                                                                                                 | E: R1                                                                        |
| 12     | 4              | in-flight ensure returns the old config                                                                                                                                                                | E: lease plus root compare. P12.                                             |
| 12     | 5              | kpsewhich timeout, memoization, identity                                                                                                                                                               | E: probe discipline (§1.7). P17.                                             |
| 12     | 6              | wall-clock escalation                                                                                                                                                                                  | M                                                                            |
| 12     | —              | mutations: PWD; sync trash; TEXMFHOME exemption                                                                                                                                                        | M; K; M                                                                      |
| 12     | —              | ctime spurious rebuilds                                                                                                                                                                                | E: ctime only invalidates the stat cache                                     |
| 13     | 1              | weak recorder validation                                                                                                                                                                               | E: strict parse; recorder digests. F17, P8.                                  |
| 13     | 2              | ensure identity                                                                                                                                                                                        | E: lease plus root compare. P12.                                             |
| 13     | 3, 5           | kpsewhich partial caching and its mutations                                                                                                                                                            | E: failed or partial probes are never cached. P17.                           |
| 13     | 4              | UNC paths                                                                                                                                                                                              | E: parser fixtures. P8.                                                      |
| 13     | —              | contracts test script                                                                                                                                                                                  | K                                                                            |
| 14     | 1              | truncated FDB accepted                                                                                                                                                                                 | E: strict parser with truncation fixtures. P8.                               |
| 14     | 2              | concurrent ensures return null                                                                                                                                                                         | M: no counter                                                                |
| 14     | 3              | contracts suite                                                                                                                                                                                        | K                                                                            |
| 14     | —              | mutations: header-less FDB; delete-generation bump                                                                                                                                                     | E (fixture); M                                                               |
| 15     | 1              | truncated before the producer rule                                                                                                                                                                     | E: fixture. P8.                                                              |
| 15     | 2              | pipe-holding descendant                                                                                                                                                                                | E: R1                                                                        |
| 15     | 3              | partial distribution-root memo                                                                                                                                                                         | E: P17                                                                       |
| 15     | —              | between-rules mutation                                                                                                                                                                                 | E: fixture                                                                   |
| latest | 1              | HIGH: signals a reused process group                                                                                                                                                                   | E: S1/S2/S5. P1, P2.                                                         |
| latest | 2              | HIGH: makeindex style via rc gives a stale PDF                                                                                                                                                         | E: any rc means always-rebuild; `INDEXSTYLE`. F4.                            |
| latest | 3              | MEDIUM: abort waits for cleanup                                                                                                                                                                        | E: I10. P3.                                                                  |
| latest | 4              | MEDIUM: descendant test accepts natural exit                                                                                                                                                           | E: R1                                                                        |
| latest | 5              | LOW: regular file accepted as a distribution dir                                                                                                                                                       | E: roots must be directories or `missing`. P17.                              |

Messages 1 and 2 were logistics, not findings.

### 5.2 Items re-mapped in revision 2 (still carried)

| Items                                                  | Disposition                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| M5.C, M6.1                                             | E: snapshot plus C2. F1, F9, F20.                           |
| M11.5                                                  | E: F17                                                      |
| M12–M15 recorder items                                 | E: strict parser, truncation fixtures and digests. P8, F17. |
| M11.7                                                  | E: P8                                                       |
| M3.6–7, M9–M11 and M15 supervision items, latest 1/3/4 | E: P1–P7, R1–R6                                             |

### 5.3 Revision-1 review (`8d2ae6f193`)

| #   | Finding                                              | Revision-3 element                                                | Regression    |
| --- | ---------------------------------------------------- | ----------------------------------------------------------------- | ------------- |
| 1   | discovery race; backdated edit                       | snapshot plus the post-run check (D1)                             | F9, F20       |
| 2   | absent-file lookups                                  | C3 tree shape                                                     | F10           |
| 3   | interrupted dir; no provenance                       | clean seeds only; outputs removed; hygiene                        | F14, F1, F21  |
| 4   | metadata-hidden edits; opaque rules; biber over HTTP | `(hash, mtime)` with a stat cache including ctime; always-rebuild | F15, F16, F3b |
| 5   | lock before publication; reused path                 | unique generations; staged hashing; commit under the lease        | P11, F19      |
| 6   | anchor exit ≠ group gone                             | release on every exit; acceptance probe (D5)                      | R6, P15       |
| 7   | lifecycle                                            | host lease (D6)                                                   | P12           |
| 8   | recorder regressions                                 | digests; fixtures                                                 | F17, P8       |
| 9   | line units                                           | §7                                                                | —             |

### 5.4 Revision-2 re-review (`8de2e323c0`)

| #   | Finding                                                                               | Revision-3 element                                                  | Regression                                  |
| --- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------- |
| B1  | lookup target changed and restored mid-build, unrecorded, gave NO against a clean YES | D1 frozen snapshot                                                  | F20                                         |
| B2  | leftover `oldflag.tex` in the seed gave OLD against a cold CLEAN                      | D2 hygiene; seeding needs both digests                              | F21 (the reviewer's exact producer removal) |
| B3  | `\pdffilemoddate`                                                                     | D3 state is `(hash, mtime)`; installation identity                  | F22                                         |
| 4   | opaque recipes                                                                        | D4 always-rebuild, empty generation, honest `current`               | F4, F5, F16, F3b, F24                       |
| 5   | writers                                                                               | D5 threat model plus the acceptance probe                           | P15, R5, R6                                 |
| 6   | lifecycle serialization                                                               | D6 host lease; root compared on insert and on the existing-row path | P12                                         |
| M/L | per-engine roots and helper identities, defaults, missing roots                       | §1.7                                                                | P9, P17, F25                                |
| M/L | retry-exhaustion keys; viewer                                                         | §1.10, two keys plus header                                         | P16                                         |
| M/L | artifact pinning; expired URLs; SyncTeX after retirement                              | §1.11                                                               | F26                                         |

---

## 6. Test strategy

### 6.1 Real TeX fixtures

These run on POSIX CI with TeX and are skipped when it's absent. Each goes through `ManuscriptService.compile` and asserts:

- whether TeX ran;
- the key;
- `current`;
- the PDF text;
- that nothing outside the active generation and `artifacts/` was written.

| ID  | Fixture                                                                                                                                                                                  | Assertions                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | plain + `\include` from a subdirectory + image                                                                                                                                           | first build (A1); unrelated **edit** is a hit; unrelated **add** rebuilds; chapter edit; image delete runs TeX, and the old PDF is **not** republished (R3) |
| F2  | BibTeX: two `.bib` files and a local `.bst`                                                                                                                                              | cited, uncited and `.bst` edits                                                                                                                             |
| F3  | Biber with local data plus `.bbx`                                                                                                                                                        | edits                                                                                                                                                       |
| F3b | Biber with an `http://127.0.0.1` source                                                                                                                                                  | always-rebuild; a changed response appears on the next compile                                                                                              |
| F4  | makeindex `-s layout.ist` via `.latexmkrc`                                                                                                                                               | always-rebuild, cold; a style edit, including one with mtime restored, appears                                                                              |
| F5  | glossaries rc recipe                                                                                                                                                                     | always-rebuild; a definition edit appears                                                                                                                   |
| F6  | LuaLaTeX + fontspec + makeindex; Lua `io.open` data file                                                                                                                                 | a data edit appears                                                                                                                                         |
| F7  | small thesis                                                                                                                                                                             | cold; hit (same key, no TeX); section edit is one seeded `-g` run; the clean seed is byte-identical afterwards                                              |
| F8  | paths: symlink and ancestor retarget; `alias/../x.tex`; absolute external input; symlinked root; case-insensitive volume; **root moved to a tree with the same filename during a build** | correct text; an old-root result is never current                                                                                                           |
| F9  | edit `sub.tex` OLD→NEW during the build: plain, and with mtime restored to 1700000000                                                                                                    | **the first reply** is NEW and `current: true` (after an internal recompile), or `current: false`. Never OLD and current.                                   |
| F10 | `\IfFileExists`, `\openin` and `\input@path` targets created later; `\graphicspath{{first/}{second/}}` with `first/fig.pdf` added; local `lipsum.sty`                                    | the next compile shows the new file                                                                                                                         |
| F11 | missing package fails, then the package is added to the project                                                                                                                          | rebuild succeeds; the failed generation never seeds                                                                                                         |
| F12 | abort mid-pass, then recompile                                                                                                                                                           | seeds from the clean generation; no processes remain from the aborted group                                                                                 |
| F13 | stamp: engine; rc; env; root move; TeX Live database touched (fake TL layout)                                                                                                            | empty generation each time                                                                                                                                  |
| F14 | killed after PARTIAL is written to a generated input                                                                                                                                     | next compile shows COMPLETE                                                                                                                                 |
| F15 | same-size edit with mtime restored                                                                                                                                                       | rebuild                                                                                                                                                     |
| F16 | rc with `add_cus_dep` reading a computed aux file name                                                                                                                                   | always-rebuild; new content every time                                                                                                                      |
| F17 | in the clean generation, delete `.fls`, or remove the `sub.tex` entry from the FDB; then edit `sub.tex`                                                                                  | rebuild with the edit; seeding falls back to empty                                                                                                          |
| F18 | un-rewritten clone of a read-only seed, `-g`                                                                                                                                             | run fails; seed unchanged. Rewritten clone: seed byte-identical.                                                                                            |
| F19 | two runs with identical PDF/SyncTeX output and different logs                                                                                                                            | two per-run logs                                                                                                                                            |
| F20 | **B1:** TeX loops on `\IfFileExists{go.flag}`; the test creates and then removes the probed `opt.tex` in the live tree, then creates `go.flag`                                           | the result equals a clean build of the snapshot, and `current` reflects live-vs-snapshot                                                                    |
| F21 | **B2:** v1 writes `oldflag.tex` via `\openout` and inputs it if it exists; v2 removes the producer                                                                                       | v2 equals a cold build (CLEAN); hygiene fires (S13)                                                                                                         |
| F22 | **B3:** `\pdffilemoddate{dep.tex}` printed; `touch dep.tex`                                                                                                                              | rebuild with the new date                                                                                                                                   |
| F23 | XeLaTeX: image edit; project-local `.otf` edited in place                                                                                                                                | both rebuild (S14)                                                                                                                                          |
| F24 | project contains `texmf/ls-R`                                                                                                                                                            | always-rebuild                                                                                                                                              |
| F25 | `TEXMFHOME` missing at the first build, created later with a shadowing `.sty`                                                                                                            | rebuild                                                                                                                                                     |
| F26 | SyncTeX queried after its generation is retired; artifact pinned during a slow range read while a prune runs; request for a pruned key                                                   | SyncTeX works; the read completes; 410 with `{ latestKey, currentKey }`                                                                                     |

### 6.2 Deterministic tests (no TeX)

| ID  | Test                                                                                                                                                                                                                         | Kills mutation                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| P1  | exit, then every timer fires: zero kills                                                                                                                                                                                     | no unreaped check                                         |
| P2  | fake PGID reuse: no signals after exit; no signal decided by a probe                                                                                                                                                         | probe-driven signalling                                   |
| P3  | `outcome` never resolves; interrupt, cancel and timeout replies arrive anyway                                                                                                                                                | awaiting cleanup                                          |
| P4  | anchor ignores release: one SIGKILL at 1 s while unreaped. External kill: stdin still closed.                                                                                                                                | no fallback; no release after a kill                      |
| P5  | abort, then compile the same document: a new generation starts at once                                                                                                                                                       | waiting on cleanup; reusing a directory                   |
| P6  | signal requested from a microtask: deferred to a timer and re-checked                                                                                                                                                        | synchronous signals                                       |
| P7  | Windows: taskkill hangs or fails; no taskkill after leader exit                                                                                                                                                              | false success; taskkill after exit                        |
| P8  | criterion, manifest and parser, property-based: fractional times, quoted/UNC/drive-relative paths, truncation before and between rules, header-less FDB, garbage; no hashing when stats are unchanged; racy entries rehashed | a hit on invalid input; a C clause dropped; ctime ignored |
| P9  | stamp: one case per field, including each helper, each tree, a missing root and the TeX Live database                                                                                                                        | a field dropped                                           |
| P10 | post-run check: any change to a D entry, tree shape, stamp or out-of-snapshot dependency gives a recompile; 3 builds, then `current: false`                                                                                  | publishing a stale result as current; unbounded retries   |
| P11 | the generation's PDF is replaced during staging, and served bytes still hash to K; idempotent install; crash between install and commit                                                                                      | hashing before the copy                                   |
| P12 | lifecycle: a writer paused **before the hook** after T3's delete commit is refused or swept; delete and root change **between inspection and insertion**; existing row with a stale root; annotation create across a delete  | missing lease; root not compared on either ensure path    |
| P13 | hygiene: a seed file read and not rewritten triggers an empty rebuild; rewritten files don't                                                                                                                                 | no hygiene; false positives                               |
| P14 | seeding: a digest mismatch gives empty; a rewrite residue gives empty; only `CleanGeneration` can seed                                                                                                                       | seeding from unverified generations                       |
| P15 | acceptance probe: non-ESRCH at the deadline means no seed; ESRCH after zombie reaping means accepted; no signal ever follows                                                                                                 | accepting without the probe; signalling on the probe      |
| P16 | after retry exhaustion, the reply, snapshot, subscription events, `latest` route and `?current=1` agree on `current_key`, `latest_key` and the header                                                                        | silent `current: false`                                   |
| P17 | probe: timeout, partial output and a non-directory root are never cached, and give no hit; the cache is invalidated by a `texmf.cnf` stat change or env change                                                               | memoizing failures                                        |

### 6.3 Real-process POSIX tests (sh only; Linux and macOS)

| ID  | Test                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------- |
| R1  | job exits 7, leaving a TERM-ignoring `sleep 30` that holds stdout: status 7; straggler gone ≤ 200 ms after the status (2 s bound) |
| R2  | release at 200 ms: all members gone ≤ 100 ms                                                                                      |
| R3  | helper Node process with an anchor is SIGKILLed: group gone ≤ 500 ms                                                              |
| R4  | job SIGTERMs its own group: anchor reports 143                                                                                    |
| R5  | job starts a `setsid` grandchild: documented out of scope; outcome makes no claim about it; its generation is never reused        |
| R6  | anchor killed from outside: release; the watcher kills the job; `groupEmpty` is reported truthfully                               |

### 6.4 Mutation checklist

Each mutation must fail at least one test.

| Mutation                                                | Must be caught by |
| ------------------------------------------------------- | ----------------- |
| run TeX against the live tree in place of the snapshot  | F20               |
| drop C3                                                 | F10               |
| drop mtime from the state                               | F22               |
| ignore ctime                                            | F15, F9           |
| skip hygiene                                            | F21               |
| seed from the last generation in place of the clean one | F14, F11          |
| keep the clone's `main.pdf`                             | F1                |
| skip the FDB rewrite or read-only                       | F18               |
| hash before staging                                     | P11               |
| commit without the lease                                | P12               |
| treat an rc as exact                                    | F4, F16           |
| treat a URL source as exact                             | F3b               |
| drop the font rule                                      | F23               |
| cache a failed probe                                    | P17               |
| accept without ESRCH                                    | P15               |
| drop `INDEXSTYLE`                                       | F4                |
| drop the subdirectory mirror                            | F1                |

---

## 7. Simplicity

Physical lines throughout. Today compiler.ts has 1,487 and ManuscriptService.ts 3,176, for **4,663** (4,340 non-blank).

| Remove or replace                                                                        | Today | Replacement (estimate)                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compiler.ts:402-717` termination                                                        | 316   | supervisor with the acceptance probe ~190                                                                                                                                                                                                        |
| `compiler.ts:786-1226` path containment, kpsewhich exemption, `collectBuildDependencies` | 441   | strict FDB/`.fls` parse, D, hygiene ~200                                                                                                                                                                                                         |
| `compiler.ts:1227-1487` `compileLatex`                                                   | 261   | `startLatexmk` ~140                                                                                                                                                                                                                              |
| (new, latex package)                                                                     | —     | snapshot and seeding (clone with fallback, rewrite, verify, drop outputs, mirror, read-only): ~170. Input state (walk, stat cache, criterion, post-run check): ~170. Installation identity (PATH lookups, cached probe, `ls-R`/cnf/tlpdb): ~150. |
| `ManuscriptService.ts:154-551` manifest and freshness                                    | 398   | manifest store and hit ~110                                                                                                                                                                                                                      |
| `ManuscriptService.ts:1226-1282` ensure                                                  | 57    | ~40                                                                                                                                                                                                                                              |
| `ManuscriptService.ts:1647-1930` `tryStartPending`                                       | 284   | compile job ~190                                                                                                                                                                                                                                 |
| `ManuscriptService.ts:2002-2427` runner exit                                             | 426   | publication with pinning ~200                                                                                                                                                                                                                    |
| lifecycle generation map                                                                 | ~25   | lease helper ~25                                                                                                                                                                                                                                 |

**Estimate:**

| Part                                          | Lines                            |
| --------------------------------------------- | -------------------------------- |
| latex package (469 kept + ~1,020 new)         | ~1,490                           |
| ManuscriptService.ts (~1,986 kept + ~565 new) | ~2,550                           |
| **Total**                                     | **≈ 4,050 physical**, −13%, ±10% |
| host lease patch (outside the two files)      | ~40                              |

A native directory-clone binding, if adopted (§8), adds about 60 lines of C plus build glue.

The real reduction is in risk surface. These all go: the kpsewhich exemption, path canonicalization and containment, revision 2's pre-run live validation, the generation counter, the ensure retries, the tombstone table, and every mutable reused directory. About 1,000 lines of recorder and kpsewhich tests are replaced by §6.

---

## 8. Open questions

Only questions that change the design are listed.

1. **Snapshot cost off APFS.** Per-file copy is about 0.1 ms per entry plus bytes on this machine (8,902 entries ≈ 1–2.6 s). ext4 and NTFS weren't measurable here, and a `stateDir` on another volume forces a copy. Options: a native `clonefile` binding on macOS (58–71 ms for 8,902 entries); reflink on btrfs/XFS; block cloning on ReFS/Dev Drive later. **Recommendation:** ship per-file `fs.cp` (FICLONE where available) with the 50,000-entry bound, measure ext4 and NTFS in CI and on real projects, then add the macOS binding if typical projects exceed a few thousand entries.
2. **Large workspaces.** A T3 project may be a code repository with a `paper/` directory and a large `node_modules`. Options: fail over the bound; or link dependency-cache directories live, as is done for VCS metadata, at the cost of residual absent lookups inside them. **Recommendation:** fail with an actionable message in Phase 1 and revisit with real data.
3. **`../` above the project root** resolves inside the generation and fails loudly. **Recommendation:** accept and document it. Absolute paths and `TEXINPUTS` still work.
4. **XeLaTeX font rule** (exact coverage plus the snapshot font rule) versus making XeLaTeX always-rebuild. **Recommendation:** the font rule (S14 evidence).
5. **Host lease** is an upstream patch to T3 (`serverExtensions` plus `ProjectService`). **Recommendation:** yes. It's about 40 lines, recorded in `UPSTREAM_PATCHES.md`.
6. **Windows:** a Job Object, `ctime` = ChangeTime, acceptance without a group probe. **Recommendation:** gate all three on Windows CI.
7. **Migration:** forward-only `004`, or a squash. **Recommendation:** forward-only.

---

## 9. Non-contested areas

This is unchanged from revision 1, except that annotation liveness moves to §3. Items marked "spot-checked" were confirmed by hand.

**Sound:**

- **Annotations:** transactions, `RETURNING`, subscribe-first.
- **`ManuscriptEvents`:** bounded queues, resync.
- **Artifact routes:** auth, ranges, streaming.
- **Server integration:** inventory failure deletes nothing.
- **Licensing.**

**Needs attention:**

1. **Medium:** non-finite `NormalizedRect` and SyncTeX `x`/`y` (`contracts/src/compile.ts:4-9`, spot-checked). Use `Schema.Finite` with 0..1 bounds.
2. **Medium: scope mismatch** between `annotations.list` (`orchestration:read`, `scopes.ts:75`) and `manuscript.get`/`subscribe` (`filesystem:read`, `:64-65`). `problems` and `log` sit under `orchestration:read`. The PDF/SyncTeX routes use `orchestration:read`, while the SyncTeX RPCs need `filesystem:read` (spot-checked).
3. **Medium:** the snapshot is filtered per document (`ManuscriptService.ts:2698-2701`), but `annotations_replaced` carries the whole project (spot-checked).
4. **Medium: synchronous work outside the compile path:**
   - `withSynctexIndex` re-parses on every call;
   - the outline is rebuilt per snapshot;
   - `readPdfPageSizes` inflates without a cap;
   - `listRepositoryDocuments` is unbounded.
5. **Low:**
   - `notifyProjectCreated` inspects synchronously inside `create`;
   - `updateSettings` has no transaction;
   - there are two scope registries;
   - `phase1-backend-api.md:85,87` is stale.
6. **Dead code:**
   - `latex/src/bib.ts` (1,012 lines);
   - most of `notes.ts`;
   - `parseSynctex`;
   - `sourceExcerpt`;
   - unused contract exports.

---

## Appendix: spikes

The spikes ran in scratch directories outside the repo; none are committed. `gen.py` builds the thesis fixture (§1.12). Revision-1 spikes A1–K4 are described in revision 1 (`8d2ae6f193`).

| Spike | Steps                                                                                                                            | Result                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1    | cold build of the thesis, then rerun                                                                                             | 6.5–6.9 s (4 pdflatex, 3 bibtex, 3 makeindex); up-to-date in 0.13 s                                                                                                                                                                                                                                                                                                                                                            |
| S2    | clone a generation at a new path                                                                                                 | `cp -c` 22 ms, `cp` 53 ms (44 MB). Rules embed the out-dir path, so 3.2 s of reruns.                                                                                                                                                                                                                                                                                                                                           |
| S3    | clone plus FDB path rewrite                                                                                                      | 0.13 s up-to-date. Section edit: 1.77 s incremental, 1.70 s `-g`. `.bib` edit: 1.57 s / 2.17 s. Seed untouched.                                                                                                                                                                                                                                                                                                                |
| S4    | clone without rewrite and `-g`; clone with the FDB deleted                                                                       | latexmk ran bibtex and makeindex **on the seed's paths, modifying the seed**                                                                                                                                                                                                                                                                                                                                                   |
| S5    | seeded clone (rewrite, drop `.fls`/`.log`)                                                                                       | 0.13 s; `-g` with no change 1.64 s; `-g` section edit 1.66 s                                                                                                                                                                                                                                                                                                                                                                   |
| S6    | read-only seed with an un-rewritten clone, `-g`                                                                                  | exit 12; seed not modified                                                                                                                                                                                                                                                                                                                                                                                                     |
| S7    | same-size edit, then `touch -t 2023…`                                                                                            | mtime 1699938800; ctime moved forward                                                                                                                                                                                                                                                                                                                                                                                          |
| S8    | LuaLaTeX reads `data.txt` via `io.open`                                                                                          | recorded in the `.fls` and FDB; an edit reruns (`luatex-core.lua`)                                                                                                                                                                                                                                                                                                                                                             |
| S9    | Node walk with lstat; stat and sha256 of D                                                                                       | 274 entries 4.2 ms warm, 11.6 ms cold; 11,834 entries 185–203 ms warm. 322 recorded paths: stat ≈ 1 ms; sha256 of 53 MB in 23–49 ms.                                                                                                                                                                                                                                                                                           |
| S10   | seeded clone with outputs removed, `-g`, section edit                                                                            | 1.75 s; fresh PDF and SyncTeX                                                                                                                                                                                                                                                                                                                                                                                                  |
| S11   | snapshot cost                                                                                                                    | thesis (274 entries, 51 MB): directory `clonefile` 1.5–1.9 ms, `cp -c` 36–38 ms, Node `fs.cp` FICLONE 63–174 ms, `cp` 116–123 ms, `fs.cp` copy 70–82 ms. 8,902 entries / 173 MB on the same volume: directory `clonefile` 58–71 ms, `cp -c` 1.10–1.24 s, `ditto --clone` 1.35 s, `fs.cp` 1.0–2.1 s, `cp` 2.5–2.6 s. Cross-volume from a loaded disk image: 141–167 s. A live edit after the clone doesn't affect the snapshot. |
| S12   | thesis built in `gen/A/src`, then seeded `gen/B` (fresh snapshot, out cloned and rewritten, outputs dropped), `-g`, section edit | 3 rule runs, edit present. FDB: 241 relative source paths, none absolute into `src/`. Hygiene: 26 seed reads, **0 flagged**. SyncTeX `Input:` is `<gen>/src/./main.tex`.                                                                                                                                                                                                                                                       |
| S13   | `oldflag.tex` producer removal                                                                                                   | v1: OLD; v2 seeded: OLD; v2 cold: CLEAN. Hygiene flags `oldflag.tex`.                                                                                                                                                                                                                                                                                                                                                          |
| S14   | XeLaTeX with fontspec (file-named `.otf`) and a PNG                                                                              | FDB rules `xelatex`, then `xdvipdfmx` (source only the `.xdv`). Image recorded in the `.fls`; **font file not recorded**.                                                                                                                                                                                                                                                                                                      |
| S15   | `kpsewhich -engine=… -expand-var=… -show-path=tex -show-path=bib`                                                                | one call returns every tree and both paths; ≈ 70 ms per engine. Repeated `-var-value` flags print one value only.                                                                                                                                                                                                                                                                                                              |
| S16   | (planned for implementation) Windows and ext4 snapshot cost; Windows ctime                                                       | —                                                                                                                                                                                                                                                                                                                                                                                                                              |
