# Compile cache, process supervision and project lifecycle: Phase 1 redesign

Status: **revision 2, for design review.** Revision 1 (`8d2ae6f193`) went through an independent design review, which returned "design needs revision": three blockers, four high, two medium/low (§5.3). This revision:

- replaces the cache decision and the work-directory model;
- amends supervision and lifecycle;
- re-maps the review history.

No production code is changed by this document.

Branch `papilot/phase1-backend-v2`, based on `dd6c520afb`. Scope: the three contested areas of the Phase 1 backend: the compile build cache, compile process supervision, and project ensure/delete/recreate races. It replaces the recorder-proof cache in `papilot/packages/latex/src/compiler.ts` and `papilot/server/src/services/ManuscriptService.ts`. Every scenario in the review history is an acceptance case (§5).

Environment for every measurement below: latexmk 4.87, TeX Live 2026 / MacTeX, macOS 26 on APFS (a disk image under load), Node 26.14.0. Production flag set: `-norc [-r rc] -pdf -outdir=… -jobname=… -recorder -synctex=1 -interaction=nonstopmode -no-shell-escape -f -file-line-error ./main.tex`.

Labels used throughout:

- `A1`…`K4`: revision-1 spikes;
- `S1`…`S10`: revision-2 spikes;
- `R1`…`R9`: the reviewer's reproductions of revision 1.

The appendix lists the spikes.

## 0. Decision summary

1. **Standard.** Make semantics with no stale PDF. A compile reuses its last result exactly when no real dependency changed. Anything Papilot can't establish counts as a change. A reply is marked current only when the inputs it was built from are verified to be the inputs as they stand.
2. **Completeness criterion, in one sentence:** _the last accepted result of a document is current exactly when its compile stamp is unchanged, every file in its recorded dependency set has the same content and every recorded absence is still absent, and the set of path names under its search roots is unchanged_ (§1.4).
3. **latexmk builds; Papilot judges.** latexmk's own "up-to-date" verdict missed three kinds of change: absent-file lookups that later appear (R2), edits that restore mtime (R4), and edits during the run that first discovered a file (R1). Papilot decides reuse with the criterion, and latexmk runs the passes. latexmk's FDB remains the source of the dependency set, because it already merges TeX's recorder with bibtex/biber log parsing.
4. **Immutable generations.** Every build runs in a new generation directory with a unique, never-reused path, seeded by cloning the last _accepted_ generation (22 ms to clone 44 MB on APFS, S2). Accepted generations are read-only. Failed, interrupted, rejected and abandoned generations are never seeds. This one rule closes interrupted-state reuse (R3), sticky failures, old writers reaching a replacement directory (R5) and leftovers corrupting later builds (R6).
5. **Always `latexmk -g` in a seeded clone.** On a seeded clone, forcing every rule costs about what incremental costs: a section edit takes 1.66–1.75 s against 1.77 s, and a `.bib` edit 2.17 s against 1.57 s (S3, S5, S10). Every "will latexmk notice this?" judgement disappears. A cold build is 6.5–6.9 s.
6. **Validate, then publish.** Papilot snapshots the inputs before the run and checks them after. A result is published as current only if nothing it read changed during the run, and neither the tree shape nor the stamp did. Otherwise it retries, up to three attempts, then publishes with `current: false`. Content hashes are cached by full stat including ctime, which `touch` can't restore (S7).
7. **Publication.** Stage, hash the _staged_ bytes, install idempotently by rename, then commit only if the job, project and root are still live. Logs are kept per run.
8. **Guarantees per engine and helper are explicit** (§1.5). These are exact:
   - TeX-level reads, on every engine;
   - LuaTeX `io.open`, which LuaTeX itself records (S8);
   - bibtex, local biber data and makeindex styles.

   Custom dependencies, hooks, unexpected helper programs, shell escape and remote data sources put the document in _always-rebuild_: validated on every compile, never reused.

9. **Supervision.** The anchor stays. Papilot releases it on every exit and signals only an unreaped anchor's group. It never claims the group is empty. The caller settles immediately. Nothing waits on cleanup, because each run writes only into its own generation.
10. **Lifecycle.** Project IDs are never reused, but roots can change under an ID, and T3 commits a deletion before Papilot's hook runs. So Papilot writes a tombstone in its delete transaction, every Papilot write transaction checks it, and build commits check the live root. The generation counter and the ensure retries are deleted.
11. **Size.** The honest estimate is about 4,000 physical lines against 4,663 today (−14%). This withdraws revision 1's 3,500-line target, which mixed units (§7).

---

## 1. Compile cache

### 1.1 Standard

User value, in priority order:

1. **Never a stale PDF.** If anything the document depends on changes, the next compile runs TeX. A reply never claims to be current for inputs it wasn't built from.
2. **Edits cost what they require.** A changed chapter costs one pass over aux state that already converged, not a cold build.
3. **Unchanged projects compile almost instantly**, including after a server restart.
4. **Editing unrelated files doesn't recompile.** Examples are notes, an unincluded chapter, a README, or another document's assets.

Definitions:

- A **real dependency** is any file a build tool read or looked up to produce the result, plus the compile configuration and the TeX installation.
- A result is **current** when it equals what a clean build would produce from the inputs as they stood when the result was validated, up to the residuals in §1.15.

### 1.2 Why fifteen rounds did not converge

The branch tries to _prove_ a previous PDF is reusable. It parses recorder files itself, resolves and canonicalizes paths itself, exempts the TeX distribution via kpsewhich, and fingerprints the result by `(size, mtime)` (`compiler.ts:786-1226`, `ManuscriptService.ts:154-551`). Each round found a new hole, and every hole failed towards a stale PDF. The branch also keys build directories by the pre-build tree hash (`ManuscriptService.ts:1793-1794`), so every edit is a cold build: 6.5–6.9 s on the thesis fixture.

### 1.3 What revision 1 got wrong

Revision 1 made latexmk's "nothing to do" the cache hit, in one persistent work directory per document, with guards that could only add work. The review reproduced failures on this machine:

| #   | Reproduction                                                                                                                                                                                                                                    | Root cause in revision 1                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| R1  | `sub.tex` edited OLD→NEW after TeX read it in the final pass. latexmk exits 0 and the PDF says OLD. The FDB-time audit fired, but only for the _next_ compile; an edit backdated to mtime 1700000000 defeated it entirely.                      | Published first and audited later. The audit compared timestamps.                                 |
| R2  | `\IfFileExists`, `\openin` or `\input@path` probe a file that is absent at the first build. Creating it later gives zero passes. `\graphicspath{{first/}{second/}}`: adding `first/fig.pdf` ahead of `second/fig.png` gives zero passes.        | The recorder and latexmk only record successful opens. The shadow audit was a filename heuristic. |
| R3  | Killed after TeX wrote PARTIAL to a generated input. `latexmk -g` then exits 0 with PARTIAL; a fresh dir gives COMPLETE. A deleted input gives exit 12 and "no output PDF file produced", yet the old PDF still sits at the expected path.      | Mutable work dir reused after interruption. "Publish if a PDF exists" has no provenance.          |
| R4  | A same-size edit with mtime restored gives OLD with zero passes. So does an `.ist` changed in place with mtime restored (the stamp is unchanged). So does an `add_cus_dep` rule reading a computed aux filename, and biber with an HTTP `.bib`. | Trusting `(size, mtime)`; opaque rules.                                                           |
| R5  | Hash A, then `work/` is replaced, then copying by path gives bytes ≠ key A. An old writer reopening its absolute path writes into the replacement dir.                                                                                          | Stable, reused work path; hash taken before the copy.                                             |
| R6  | A `setsid()` grandchild is still alive when the anchor reports exit 0. An externally killed anchor can leave members alive.                                                                                                                     | Treating anchor exit as "group gone".                                                             |
| R7  | `workspaceRoot` changes under the same ID. T3 commits a deletion before Papilot's hook runs (`ProjectService.ts:898`). `AnnotationService.create` checks liveness outside the actor (`:294`).                                                   | Relied on ID non-reuse alone.                                                                     |
| R8  | Removing `.fls`, or deleting the `sub.tex` entry from the FDB, then editing `sub.tex` gives zero passes.                                                                                                                                        | latexmk's database was the only record.                                                           |

Revision-2 spikes add one more reason the stable directory can't simply be replaced by copies:

- **Clone without rewrite (S2, S4).** latexmk embeds the absolute out dir in rule names (`bibtex /…/gA/main`) and in FDB paths. A clone at a new path therefore reruns as if new (3.2 s). With `-g`, latexmk **ran bibtex and makeindex against the seed directory's paths, modifying the seed**. Deleting only the clone's FDB made latexmk rebuild its rules from the cloned `.log`/`.fls` and again write into the seed.
- **Clone with rewrite (S3, S5).** Rewriting the seed path in the FDB and dropping the `.fls`/`.log` gives correct incremental behaviour and leaves the seed byte-identical.

Conclusions: "latexmk's verdict is the hit" is unsafe, a stable work directory is unsafe, and generations need a verified seeding protocol (§1.6).

### 1.4 Options and the completeness criterion

| Option                                         | Hit decided by                           | Edit unrelated file | Add unrelated file             | Absent-file lookups      | Metadata-hidden edits | Verdict                        |
| ---------------------------------------------- | ---------------------------------------- | ------------------- | ------------------------------ | ------------------------ | --------------------- | ------------------------------ |
| (a) hash the whole workspace                   | content hash of the tree                 | rebuild             | rebuild                        | ✓ in workspace           | ✓                     | rejected: breaks requirement 4 |
| (b) latexmk's verdict, stable dir (revision 1) | latexmk                                  | hit                 | hit                            | ✗ (R2)                   | ✗ (R4)                | rejected on evidence           |
| (c) record failed lookups                      | recorded opens + recorded failed lookups | hit                 | hit unless looked up           | partial                  | still needs hashes    | rejected (below)               |
| **(d) dependency hashes + tree shape**         | the criterion                            | **hit**             | rebuild (≈1.7 s on the thesis) | ✓ under the search roots | ✓                     | **chosen**                     |

**Why not (c).** TeX's recorder and latexmk record successful opens only. Failed lookups surface only through kpathsea debug tracing (`-kpathsea-debug`). That output is engine-wide, high-volume, version-specific, and blind to readers that bypass kpathsea: `fopen` of explicit paths, biber's own resolution, and Perl in rc rules. A tracker built on it is the parallel tracker that failed for fifteen rounds, and it would still need a fallback for non-kpathsea readers. Option (d) covers every reader with one rule, at the price of rebuilding when files are added, removed or renamed. That happens far less often than editing.

**Criterion C.** The last accepted result of a document is current exactly when all of these hold. Anything Papilot can't establish counts as "not current": a parse failure, an unreadable file, a walk over the bound, a missing or old-version manifest.

1. the **compile stamp** is unchanged (§1.7);
2. every path in the **recorded dependency set D** has the same sha256, and every **recorded absence** is still absent;
3. the **tree shape** of every **search root** is unchanged.

The terms:

- **D** is assembled when a result is accepted, and holds paths exactly as recorded, resolved by the OS against the run's cwd. There's no canonicalization and no exemptions, so TeX-distribution files are hashed like any other input. It is the union of:
  - every source of every rule in latexmk's FDB. That covers TeX reads (via `-recorder`, including LuaTeX `io.open`, S8) and bibtex/biber data and style files (latexmk parses `.blg`/`.bcf`);
  - makeindex style files from the `.ilg` "Scanning style file" line, which latexmk doesn't record (D3);
  - minus files generated inside the generation.
- **Recorded absences** are files latexmk lists as missing (its "No file …" handling), plus recorded inputs that didn't exist.
- **Search roots** are:
  - the canonical workspace root;
  - `TEXMFHOME`, if it exists;
  - every existing directory named in user-set kpathsea path variables, outside the TeX installation.
- **Tree shape** is the sorted list of `(relative path, type, symlink target)` for every entry under a root. It records names only, no content. Directory symlinks are followed once, deduplicated by realpath. Excluded:
  - VCS metadata directories `.git`, `.hg`, `.svn` and `.jj`;
  - editor and OS scratch names: `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*~`, `.#*`, `#*#`, `.*.sw?`, `4913`, `*___jb_tmp___`, `*___jb_old___`, `.~lock.*#`;
  - entries the run itself recorded as written.

  A file whose name is excluded is still content-checked if TeX actually read it, because it's then in D.

**Why this is Make semantics.** Editing a file outside D changes neither D's hashes nor the tree shape, so it's a hit. Examples: notes, an unincluded chapter, a README, another document's assets. Any add, remove or rename under the roots causes one rebuild. That is the deliberate over-approximation that covers absent-file lookups, including `\graphicspath` ordering and local shadowing, without tracing lookups per engine.

### 1.5 Guarantees per engine and helper

Coverage is classified for each accepted result and stored in its manifest:

- **exact**: criterion C decides reuse.
- **always-rebuild**: every compile runs and is validated, and the result is never reused.
- **unverifiable**: the result is published with `current: false` and never reused.

| Reader                                                                                                     | How its reads enter D                                                                                                                             | Content edits                   | Absent-file lookups                       | Coverage                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------- |
| pdfTeX, XeTeX, LuaTeX: TeX-level opens (`\input`, `\include`, `\openin`, packages, classes, fonts, images) | `-recorder` → FDB                                                                                                                                 | exact                           | exact under the search roots (tree shape) | exact                                                                        |
| LuaTeX `io.open` from Lua code                                                                             | LuaTeX's built-in `luatex-core.lua` wraps `io.open` with `kpse.record_input_file`; S8 shows a data file in the `.fls` and FDB and a rerun on edit | exact                           | tree shape                                | exact; other Lua file APIs are a residual (§1.15)                            |
| bibtex, bibtex8, bibtexu (local `.bib`, `.bst`)                                                            | latexmk `.blg` parsing → FDB                                                                                                                      | exact                           | tree shape                                | exact                                                                        |
| biber, local data and styles (`.bbx`/`.cbx`/`.dbx`)                                                        | latexmk `.bcf`/`.blg` parsing → FDB                                                                                                               | exact                           | tree shape                                | exact; biber's own config file is a residual                                 |
| biber, remote data source (`http(s)://`)                                                                   | detected in the `.bcf`                                                                                                                            | —                               | —                                         | always-rebuild (R4)                                                          |
| makeindex, any arguments, style via `-s`/`INDEXSTYLE`                                                      | FDB (`.idx`) + `.ilg` style line                                                                                                                  | exact, including restored mtime | tree shape                                | exact                                                                        |
| custom dependencies (`add_cus_dep`), glossaries recipes included                                           | unknown                                                                                                                                           | —                               | —                                         | always-rebuild (R4)                                                          |
| hooks (`add_hook`) or a helper command running an unexpected program                                       | unknown                                                                                                                                           | —                               | —                                         | always-rebuild                                                               |
| shell escape enabled                                                                                       | unknown                                                                                                                                           | —                               | —                                         | always-rebuild                                                               |
| TeX installation                                                                                           | stamp: binary identity + TeX Live package database                                                                                                | —                               | —                                         | TeX Live: exact. Other distributions: binary identity only, residual (§1.15) |

How Papilot classifies:

- **Papilot's rc** is loaded last (`-norc [-r project.rc] … -outdir=… -r papilot.latexmkrc`). It writes `papilot-effective.txt` into the generation with:
  - the effective helper command strings (`$latex`, `$pdflatex`, `$lualatex`, `$xelatex`, `$bibtex`, `$biber`, `$makeindex`);
  - the entries of `@cus_dep_list`;
  - the keys of `%hooks`.

  Both are package variables in latexmk 4.87 (`latexmk.pl:1281`, `:399`).

- **Exact coverage requires all of:**
  - no custom dependencies and no hooks;
  - each helper command runs the expected program;
  - every FDB rule is of a known kind (engine, `bibtex`, `biber`, `makeindex`);
  - no URL data source in the `.bcf`;
  - shell escape off;
  - every recorded path resolves unambiguously against the run's cwd. A Windows drive-relative `D:foo` or a device path doesn't.

  Otherwise the result is always-rebuild, and the reason is logged and returned.

- **Unverifiable** applies when the recorder outputs don't strict-parse or the walk exceeds its bound.

### 1.6 The model

```
<stateDir>/papilot/builds/<projectId>/docs/<docKey>/      docKey = sha256(document path)[:16]
  gen/<genId>/          one build. genId: 32 random hex, never reused. Read-only once accepted.
  artifacts/<K>/        immutable main.pdf + main.synctex.gz. K = sha256 of the staged bytes.
  logs/<runId>.log      one per run, bounded
```

SQLite (`manuscript_builds`) records the accepted generation, its manifest and the current artifact. Nothing is recorded by a symlink or by a fixed path.

A compile of `(project, document)` is one actor job:

1. **Hit check.**
   1. Compute the stamp.
   2. If the row holds an accepted result with this stamp and coverage `exact`, evaluate C against its manifest. Hashing is cached by full stat (§1.10).
   3. If the result is current, reply with the accepted artifact. No TeX runs. This takes about 6 ms on the thesis.
2. **Seed** a new generation `gen/<new>`.
   - Clone the accepted generation if it exists, has this stamp and its `main.fdb_latexmk` matches the manifest's digest. The clone uses `COPYFILE_FICLONE`, falling back to a copy. Then:
     1. make the clone writable;
     2. rewrite the seed's path to the new path in `main.fdb_latexmk`; the paths have equal length because IDs are fixed-length;
     3. verify that no occurrence of the seed path remains and that the FDB strict-parses;
     4. delete `main.fls`, `main.log`, `main.pdf`, `main.synctex.gz`, `*.blg` and `*.ilg`.
   - Any failure gives an empty generation, a cold build. So does a user "Force rebuild".
3. **Prepare.**
   - Mirror the document's subdirectories into the generation. latexmk's own subdirectory creation doesn't work under `-file-line-error`, which is spike A1.
   - Take the pre-snapshot (§1.10).
4. **Run** `latexmk -g …` under the anchor (§2), with `INDEXSTYLE=<doc dir><sep><inherited>`. Without it, makeindex can't find `-s layout.ist` from an external out dir (D3).
5. **Classify** the exit: success; success with errors (`-f` and a PDF exists); or failure (no PDF). The clone's outputs were deleted and `-g` always runs the engine, so **any PDF present was written by this run**. This is the provenance R3 asked for.
6. **Validate** (§1.10). On failure, retry from step 2: a new generation from the _same accepted seed_. After three attempts, publish the last one with `current: false`.
7. **Publish** (§1.11). A clean success with coverage `exact` or `always-rebuild` becomes the accepted generation; it's made read-only before the commit. Errored, failed or non-current results are published for display but never accepted.
8. **Retire** the previous accepted generation and abandoned generations once their supervisors are released. They're deleted, never renamed into a reused path. Prune artifacts beyond retention.

Because a seed is always an accepted generation, a failed or killed run can't leak state into the next build. That covers sticky errors, PARTIAL generated files and truncated FDBs. Because a seed is never written to (read-only, plus the verified rewrite), the accepted state can't change underneath a later build.

### 1.7 Exact key composition

**Compile stamp.** sha256 over a canonical JSON of the fields below. A mismatch means no hit and an empty generation.

| Field                                                                                                                                                                                                              | Why the result depends on it                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Papilot versions: layout, rc, argv template                                                                                                                                                                        | Papilot's own behaviour                                                                                     |
| engine, compiler (`latexmk`/`phitex`), `haltOnError`, `allowShellEscape`                                                                                                                                           | command-line semantics; aux files aren't portable across engines                                            |
| document relative path; host `workspaceRoot` string; canonical cwd (realpath of the document dir)                                                                                                                  | root moves and symlinked roots (`ProjectCommands.ts:213` lets `project.meta.update` change `workspaceRoot`) |
| latexmkrc relative path and sha256 of its content                                                                                                                                                                  | rc is Perl; it can change any rule                                                                          |
| TeX installation, part 1: `latexmk`, the engine binary, `bibtex`, `biber`, `makeindex`. Each is found by PATH lookup in Node, with no subprocess, and contributes `realpath, size, mtimeNs, ctimeNs`, or `absent`. | binary upgrades or a TeX Live year switch                                                                   |
| TeX installation, part 2: when the engine lives in a TeX Live layout (`<root>/bin/<arch>/`), the sha256 of `<root>/tlpkg/texlive.tlpdb`, which every `tlmgr` change rewrites. Stat-cached.                         | package installs and updates, including packages a document only probes for                                 |
| kpathsea variables: `TEXINPUTS BIBINPUTS BSTINPUTS INDEXSTYLE TEXMFHOME TEXMFLOCAL TEXMFCNF TEXMFVAR TEXMFCONFIG TEXMFDOTDIR LUAINPUTS TFMFONTS T1FONTS ENCFONTS OPENTYPEFONTS TTFONTS OSFONTDIR`, raw values      | which file a lookup resolves to                                                                             |

Not in the stamp:

- **the date.** `\today` isn't treated as a dependency, as in Papilot 0.15;
- **`PATH` itself.** The resolved binaries cover it;
- **project files.** D covers them.

**Manifest**, stored with the accepted result:

- `version`, `stamp`, `coverage`, `acceptedGen`;
- sha256 of the generation's `main.fdb_latexmk` and `main.fls`;
- D as a list of `{path (as recorded), state}`, where `state` is either `absent` or `{dev, ino, size, mtimeNs, ctimeNs, mode, sha256, racy}`;
- the tree-shape digest and entry count per search root.

The manifest is strict-decoded. Any other version or shape means no hit and an empty generation.

**Artifact key.** `K = sha256(staged pdf ‖ 0x00 ‖ staged synctex.gz)`, as 32 hex characters. `build_key = K`, so artifact URLs stay immutable per key.

### 1.8 What is read or hashed, and when

| When         | What                                                                                                                                 | Cost on the thesis                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| hit check    | stamp (≈6 stats, rc read, tlpdb stat); tree walk with lstat; stat of D; sha256 only for entries whose stat changed or that were racy | walk 4.2 ms warm / 11.6 ms cold (274 entries, S9); stat of D's 322 paths ≈1 ms (S9); **≈6 ms total** when nothing changed |
| seed         | clone the accepted generation (44 MB); FDB rewrite                                                                                   | 22 ms APFS clone; 53 ms plain copy (S2)                                                                                   |
| pre-snapshot | tree walk with lstat; sha256 of racy files                                                                                           | ≈4 ms plus the just-edited files                                                                                          |
| run          | `latexmk -g`                                                                                                                         | 1.6–2.2 s typical edit; 6.5–6.9 s cold                                                                                    |
| post         | parse the FDB, `.ilg` and effective config; tree walk; stat of D; sha256 of D entries whose stat changed                             | first acceptance hashes all of D: 53 MB in 23–49 ms (S9)                                                                  |
| publish      | clone-copy into staging; sha256 of the staged PDF + SyncTeX                                                                          | ≈37 ms for 49 MB (revision 1)                                                                                             |

All I/O is async. Papilot reads no workspace file contents except the latexmkrc, files in D, and racy files under the roots.

### 1.9 Cost on a thesis-sized project

The fixture is generated by `gen.py`. It has 201 `.tex` files: `main.tex` plus 20 `\include`d chapters in subdirectories, each with 9 `\input` sections. It also has 50 PNG figures of ~1 MB, a 300-entry `.bib` with natbib, makeindex and hyperref. On disk it's 51 MB; the output is a 44 MB generation.

| Operation                                                  | Work                                 | Wall time                                                                              |
| ---------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------- |
| Cold build, empty generation (S1)                          | 4× pdflatex, 3× bibtex, 3× makeindex | 6.5–6.9 s                                                                              |
| **Cache hit**: criterion C, nothing changed                | none                                 | **≈6 ms**. latexmk's own up-to-date check is 0.13 s (S1), 0.148–0.191 s in the review. |
| Unrelated file edited                                      | none                                 | ≈6 ms                                                                                  |
| Unrelated file added                                       | tree shape changed → seeded `-g`     | ≈1.7 s                                                                                 |
| Word edit in one section, seeded clone, `-g` (S5, S10)     | 1× pdflatex, bibtex, makeindex       | **1.66–1.75 s**; incremental without `-g` 1.77 s (S3)                                  |
| `.bib` entry edit, seeded clone (S3)                       | `-g`: bibtex, makeindex, 1× pdflatex | 2.17 s; incremental 1.57 s                                                             |
| Forced `-g` with no change (S5)                            | 1× pdflatex, bibtex, makeindex       | 1.64 s                                                                                 |
| Edit that shifts page references (revision 1, incremental) | 2× pdflatex, makeindex, bibtex       | 3.6–4.1 s                                                                              |
| Current branch, any change                                 | cold build in a fresh dir            | 6.5–6.9 s                                                                              |

### 1.10 Validation before publication

**Pre-snapshot P**, taken at time `t_pre` before spawn:

- the stamp and the host root string;
- a walk of every search root: tree shape plus lstat `(dev, ino, size, mtimeNs, ctimeNs, mode)` of every entry;
- sha256 of every **racy** regular file under the roots, meaning its mtime or ctime is ≥ `t_pre − 2 s`;
- stat (and sha256 if racy) of every path in the seed manifest's D that lies outside the roots.

**Post-run**, after latexmk exits normally: the stamp and host root again; parse the FDB, `.ilg` and `papilot-effective.txt` into D′; walk again.

**The result is current only if all of these hold:**

|     | Check                                                                                                                                                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | stamp and host root unchanged                                                                                                                        |
| V2  | tree shape unchanged, ignoring entries the run recorded as written                                                                                   |
| V3  | every path in D′ under the roots has an identical full stat in P and after the run. A racy entry also needs an identical sha256.                     |
| V4  | every path in D′ outside the roots has an identical stat, if it's in P. Otherwise its ctime must be < `t_pre − 2 s`: unchanged since before the run. |
| V5  | every recorded absence in D′ is still absent                                                                                                         |
| V6  | the recorder outputs strict-parse, keeping the revision-14/15 truncation fixtures                                                                    |

**Why it holds.**

- The kernel sets POSIX ctime on every content or metadata change, and `touch`/`utimes` can't set it. S7: with mtime restored to 2023, ctime still moved forward.
- An identical full stat across the run means no write happened during the run, so the bytes hashed after the run are the bytes the tool read.
- The 2-second racy window covers coarse timestamps (HFS+ 1 s, FAT 2 s), the way git handles "racily clean" index entries.
- On Windows, Node reports NTFS ChangeTime as `ctime`. Windows CI must confirm this (§8).

**On failure:**

- **V1–V5 fail:** retry with a new generation from the same accepted seed and a new P, up to 3 attempts. After the third, publish the last attempt with `current: false` and reason `inputs-changed-during-build`. The accepted generation and manifest stay, so the next compile rebuilds. R1's stale-but-exit-0 run therefore never reaches a client as current, whether the edit was backdated or not.
- **V6 fails on a clean run:** publish with `current: false` and reason `recorder-unreadable`, and log an error. This means a latexmk format change or a Papilot bug.

The hit check uses the same machinery against the stored manifest: full-stat equality, plus a rehash of entries that were racy when they were recorded.

### 1.11 Publication protocol

1. **Stage:** clone-copy the PDF and SyncTeX from the generation into `artifacts/.staging-<uuid>/`, then fsync.
2. **Hash the staged files** to get K. The generation can still be written by a process that escaped the group (R6). The staged copy is private to Papilot, so served bytes always hash to K (R5).
3. **Install:** rename the staging dir to `artifacts/<K>/`. If that already exists, discard the staging dir and adopt the existing one. Only complete staging dirs are ever renamed, so an existing dir is complete.
4. **Log:** write `logs/<runId>.log`, a bounded tail. Identical PDF and SyncTeX bytes can come with different diagnostics.
5. **Make the generation read-only** before committing an acceptance: `chmod -R a-w` on POSIX, the read-only attribute on Windows files. In S6, a clone whose FDB still pointed at a read-only seed failed with exit 12 instead of writing into the seed.
6. **Commit**, as one actor step and one SQLite transaction, only if all of these hold:
   - the job is still the document's current job (not cancelled or superseded);
   - no tombstone exists for the project;
   - the host project exists with the same `workspaceRoot` string the run used.

   The row, with primary key `(project_id, document)`, records:
   - K, the log path, status, `current`, problems, stamp and root;
   - for clean results, the accepted generation and manifest.

A crash between steps 3 and 6 leaves an unreferenced `artifacts/<K>/`. A later identical build adopts it, or startup GC removes it.

### 1.12 Invalidation rules

| Event                                                                                                                                                    | Detected by                                  | Action                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------- |
| Content edit to any file in D: workspace, absolute path, TEXMFHOME, distribution; includes a restored mtime or same-size edit                            | C2 (sha256, stat-cached with ctime)          | seeded `-g`                                                                  |
| Recorded input deleted                                                                                                                                   | C2                                           | seeded `-g`. TeX errors, and the old PDF isn't republished (provenance).     |
| Previously missing (recorded-absent) file created                                                                                                        | C2                                           | seeded `-g`                                                                  |
| Any file or directory added, removed or renamed under a search root. Includes `\IfFileExists` targets, `\graphicspath` order and local `.sty` shadowing. | C3 tree shape                                | seeded `-g`                                                                  |
| Symlink or ancestor-directory retarget                                                                                                                   | C3 (link target) and C2 (stat follows links) | seeded `-g`                                                                  |
| makeindex style edited, including a restored mtime                                                                                                       | C2 (`.ilg` style in D)                       | seeded `-g`                                                                  |
| latexmkrc, engine, compiler, halt or shell-escape setting, or document changed                                                                           | stamp                                        | empty generation                                                             |
| TeX binaries, TeX Live package database or kpathsea environment changed                                                                                  | stamp                                        | empty generation                                                             |
| Workspace root moved or canonical cwd changed                                                                                                            | stamp; V1; commit root check                 | empty generation; in-flight result not committed as current                  |
| Previous run failed, errored, was killed, was interrupted or failed validation                                                                           | never accepted                               | next compile seeds from the last accepted generation                         |
| Accepted generation's FDB digest mismatch, or `.fls` missing (R8)                                                                                        | seed check                                   | empty generation. Reuse is unaffected: C uses the manifest's D, not the FDB. |
| Manifest missing, invalid or old version                                                                                                                 | strict decode                                | no hit; empty generation                                                     |
| Coverage always-rebuild                                                                                                                                  | manifest                                     | seeded `-g` on every compile                                                 |
| User "Force rebuild"                                                                                                                                     | request flag                                 | empty generation                                                             |

### 1.13 Persisted state and migration

- **`manuscript_builds`** (PK `project_id, document`):
  - drop `tree_hash` and `config_hash`;
  - rename `deps_json` to `manifest_json`;
  - add `stamp`, `workspace_root`, `accepted_gen`, `current` and a per-run `log_path`;
  - `build_key` becomes K.
- **New table:** `papilot_project_tombstones(project_id PRIMARY KEY, deleted_at)` (§3).
- **Migration `004`**, forward-only: apply the schema changes, delete all build rows, and stage legacy build directories to trash. The first compile after upgrade is cold. None of 001–003 has shipped on `main`, so a squash is possible (§8).
- **Retention per document:** the accepted generation plus the in-flight one, 2 artifacts, and the last 5 logs. Startup GC removes generations, artifacts and logs that no row references, and directories of tombstoned or unknown projects.

### 1.14 Behaviour on uncertainty

| Uncertainty                                               | Behaviour                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------- |
| stamp, manifest or state can't be read or verified        | no hit; empty generation                                                  |
| seeding fails: clone, rewrite, verification or FDB digest | empty generation                                                          |
| recorder outputs don't parse                              | result `current: false`; never reused                                     |
| tree walk over the bound (50,000 entries)                 | result `current: false` (reason `workspace-too-large`); never reused (§8) |
| inputs keep changing during runs                          | three attempts, then `current: false`                                     |
| unknown rule, hook, program or URL source                 | always-rebuild                                                            |
| PATH lookup fails for latexmk                             | compile fails with "latexmk not found"                                    |
| anchor exits without a status line                        | run failed; nothing published as current                                  |
| staging, hashing or install fails                         | compile fails; the previous row is unchanged                              |

### 1.15 Residual risks

These are documented. **Force rebuild**, which uses an empty generation, remains available.

1. **Absent-file lookups outside the search roots:** absolute paths, `../` beyond the workspace, TEXMFVAR and TEXMFCONFIG. For non-TeX-Live distributions, also packages installed without a binary change, when the document only _probes_ for them; successful reads are hashed.
2. **Lookups of names excluded from the tree shape**: VCS metadata directories and editor scratch names.
3. **Filesystems without a kernel-maintained change time** (FAT, exFAT, some network mounts), and **clock skew** for V4 on network-mounted inputs outside the roots.
4. **Lua file APIs other than `io.open`**, for example `lfs` reads, unless LuaTeX's core wraps them (only `io.open` was verified, S8).
5. **System fonts that XeTeX resolves through fontconfig or CoreText.** luaotfload's name database is recorded, so LuaTeX font-index changes do rebuild.
6. **Biber's configuration file.**
7. **In always-rebuild mode, edits during the run to inputs that only opaque rules read.** These can't be validated; the next compile rebuilds anyway.
8. **A workspace above the walk bound:** results are flagged `current: false` and never reused.
9. **Processes that escape the group (`setsid`):** they write only into their abandoned generation and can't affect results, but they consume CPU until they exit (§2.5).

Classes 1, 4, 5 and 6 apply to every recorder-based design, including the current branch. Option (a) would close only the workspace part of class 1.

### 1.16 PhiTeX

`compiler: "phitex"` has no latexmk database. It always runs in an empty generation with coverage always-rebuild, under the same supervisor, validation and publication protocol. Papilot never reuses a PhiTeX result.

---

## 2. Process supervision

### 2.1 Ownership model: the anchor

This part is unchanged from revision 1. Papilot spawns `/bin/sh -c ANCHOR papilot-anchor <command> <args…>` detached (libuv `setsid`). The script is inline, so there's no asset to package for the SEA build.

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

**Release** means closing the anchor's stdin. The watcher sees EOF and SIGKILLs the whole process group. Parent death closes the pipe the same way. Measured on macOS in revision 1:

| Case                                                      | Result                            |
| --------------------------------------------------------- | --------------------------------- |
| normal exit with a TERM-ignoring, pipe-holding grandchild | group gone 13 ms after the status |
| release at 300 ms                                         | group gone at 302 ms              |
| a job that SIGTERMs its own group                         | anchor survives and reports 143   |
| Node parent SIGKILLed                                     | group gone                        |
| real latexmk + pdflatex, released at 700 ms               | all members gone at 711 ms        |

### 2.2 Signal rules (POSIX)

- **S1.** Papilot signals only `-anchor.pid`, and only while that `ChildProcess` is unreaped (`exitCode === null && signalCode === null`). An unreaped leader, even a zombie, holds its PID and its group, so the group can't have been reused.
- **S2.** Signals are sent only from timer callbacks, after re-checking S1. libuv processes its batch of reaped children inside one poll-phase callback, and a timer can't interleave with that batch.
- **S3.** No positive-PID signals. No `kill(-pgid, 0)`, `ps`, `/proc` or start-time probes.
- **S4.** The watcher kills its own group. That is always safe, because the watcher is a live member.
- **S5.** Once the anchor's exit has been observed, Papilot never signals that group again.
- **S6.** _Assumption:_ libuv is the only reaper of Papilot's children. No code in the server process calls `waitpid(-1)` or installs a SIGCHLD reaper. If something else reaped the anchor, S1's "unreaped" check would be meaningless. A structural test bans `waitpid` bindings and SIGCHLD handlers in Papilot code; the assumption is stated for dependencies.

### 2.3 Release on every exit

Papilot closes the anchor's stdin as soon as any of these happens:

- the status line arrives;
- the run is aborted, times out, is deleted or the server shuts down;
- the anchor exits for **any** reason, including an external kill.

In the last case the watcher, if it's still alive, kills the remaining members. It is a member itself, so its `kill 0` can't reach another group (R6, second half).

### 2.4 Settlement and isolation

`startLatexmk(…)` returns `{ result, abort(), outcome }`.

- `abort()` is idempotent and non-blocking: it releases the anchor.
- `result` resolves when the status line arrives and the anchor exits. It rejects **immediately** on abort or timeout. Stdio streams are destroyed at that point, and nothing waits on `close`.
- `outcome` resolves when the anchor is reaped, or at the deadline (§2.5).

**Nothing waits on `outcome`.** Each run writes only into its own generation, and the publication protocol (§1.11) stages and hashes private copies. A lingering process can't affect any later build or any published artifact. So:

- interrupt, cancel and supersede abort the run, refuse its commit (job token) and reply at once;
- the next build of the same document starts immediately in a new generation;
- the per-document slot covers only prepare → commit of the live run;
- timeouts (`timeoutMs`, default 300 s) behave like abort, plus a "timed out" failure;
- delete and shutdown release every anchor without waiting. On shutdown, the service finalizer logs outcomes that arrive within 2 s.

### 2.5 Outcome report

```
{ status: number | "none", anchor: "exited" | "signalled" | "unreaped-at-deadline",
  fallbackKill: boolean, possibleLeftover: boolean }
```

- **D1, 1 s after release:** if the anchor is still unreaped (S1/S2), send SIGKILL to `-pgid` once.
- **D2, 1 s after D1:** stop waiting.
- **`possibleLeftover`** is true when the anchor exited without a status line (killed from outside), or was still unreaped at D2. It's logged with `{projectId, document, genId, pgid}`.
- **The report never claims the group is empty.** Processes that left the group (`setsid`/`setpgrp`, R6) can't be observed or signalled safely. Their writes land in their abandoned generation. Deleting that generation while they still have files open is harmless on POSIX; on Windows the deletion is retried at startup.

The timers are diagnostics. Correctness doesn't depend on them.

### 2.6 POSIX specifics

`/bin/sh` is bash 3.2 in POSIX mode on macOS and dash on Debian/Ubuntu. The script uses only POSIX features, and CI runs the real-process tests on Linux (dash) and macOS. `detached: true` makes the anchor a session and group leader with no controlling terminal.

### 2.7 Windows

There are no process groups or zombies, but Windows doesn't reuse a PID while a handle to the process is open, and Node holds the child's handle until its exit is processed.

- **Leader:** latexmk, spawned directly with `windowsHide`.
- **Abort and timeout:** if the leader is still alive, its handle is held and its PID can't be reused. Spawn `taskkill /PID <pid> /T /F` asynchronously, with a 2 s timeout. The caller settles immediately.
- **Never taskkill after the leader has exited.**
- **`possibleLeftover`:** the leader exited while taskkill failed or timed out, or the leader was still alive at D1 + D2.
- **Normal completion:** destroy stdio on leader exit; don't wait on `close`.

Unique generations make Windows leftovers harmless to results. A tree-wide guarantee needs a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, via a small native helper (§8).

---

## 3. Project lifecycle

### 3.1 Host facts

- **Project IDs are never reused.** `project.create` rejects an existing row, deleted rows included (`apps/server/src/orchestration-v2/ProjectCommands.ts:166-170`). The command state loads tombstoned rows (`apps/server/src/project/ProjectService.ts:425`).
- **The root can change under an ID.** `project.meta.update` can change `workspaceRoot` (`ProjectCommands.ts:213`).
- **T3 commits a deletion before Papilot's `onProjectDeleted` hook runs** (`ProjectService.ts:898` onward). In between, the host says "deleted" while Papilot's rows still exist.

### 3.2 Model

- **Tombstone.** Papilot's delete step writes `papilot_project_tombstones(project_id)` in the same transaction that deletes the project's rows. **Every Papilot write transaction checks that no tombstone exists**: ensure-insert, configure, build commit, and annotation create, update, clear and delete. They all go through one `withLiveProjectTx` helper. SQLite serializes writers, so a racing write either commits before the delete transaction and is removed by it, or sees the tombstone and is rejected. A writer paused across a whole deletion therefore can't leave rows behind. This replaces `projectLifecycleGen`.
- **Ensure** is one actor step:
  1. host check: no project means `null`;
  2. existing row means return it;
  3. otherwise inspect asynchronously, insert inside `withLiveProjectTx`, then reread.

  The paper row records the root string it was inspected under. There's no retry loop and no identity comparison.

- **Build commit** checks the job token, the tombstone and the live root (§1.11). A result from an old root therefore never becomes current, even with the same document filename.
- **Reads.** `manuscript.get`, `subscribe` and the artifact routes report a row as `current: false` when its recorded root differs from the host's current root.
- **Delete** is one actor step:
  1. write the tombstone and delete the rows, in one transaction;
  2. invalidate the in-flight job token, so pending completions can't commit;
  3. release the supervisors;
  4. rename `builds/<projectId>` to `.trash-<projectId>-<uuid>`. The ID is never reused, so the path is never needed again;
  5. reply;
  6. remove the trash asynchronously and surface errors (kept).

  A stray staging install from a paused writer can recreate `builds/<projectId>/`. Startup GC removes it, because the project is tombstoned.

- **Annotations.** The liveness check in `AnnotationService.create` (`AnnotationService.ts:294`), and in the other annotation writes, moves into the write transaction as the tombstone check, instead of `requireProject` running before it.
- **Startup reconciliation** is kept. A failed host inventory deletes nothing.

### 3.3 Deleted

- `projectLifecycleGen` and `bumpProjectLifecycleGen` (`ManuscriptService.ts:837-845`, `:958`, `:1233-1249`, `:2574`);
- the two-attempt ensure retry and its root, title and generation comparisons (`:1226-1282`);
- the post-delete trash scan, which startup GC already covers.

---

## 4. Invariants

| #   | Invariant                                                                                                                      | Enforcement                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| I1  | A reply is marked current only if criterion C held against an accepted manifest, or V1–V6 passed for the run that produced it. | **By construction:** one reply path takes a `CurrentResult`, which only `checkCurrent` and `validateRun` can construct. **Property tests** P8 and P10. |
| I2  | Every decision is monotone: anything unverifiable means not current and not reused.                                            | **Property test** P8: random stamps, manifests, recorder files (truncated, garbage, missing) and walk results never yield a hit on invalid input.      |
| I3  | Seeds are accepted generations only.                                                                                           | **By construction:** the seed function takes a branded `AcceptedGeneration`, read only from a committed row. **Test** P14.                             |
| I4  | Generation paths are unique; nothing is ever renamed into, or reused under, `gen/`.                                            | **By construction:** 128-bit random IDs; no rename targets inside `gen/`. **Structural test.**                                                         |
| I5  | Accepted generations are read-only, and a seeded clone contains no reference to its seed's path.                               | **Real fixture** F18; seeding verification test P14.                                                                                                   |
| I6  | A published PDF was produced by the run that publishes it.                                                                     | **By construction:** the clone's outputs are deleted and `-g` always runs the engine. **Real fixture** F1 (deletion).                                  |
| I7  | Served bytes hash to their key.                                                                                                | **By construction:** K is computed from the staged bytes, installed by rename, idempotently. **Test** P11.                                             |
| I8  | A commit happens only if the job is live, the project isn't tombstoned and the root is unchanged.                              | **Deterministic test** P12.                                                                                                                            |
| I9  | Every Papilot write transaction checks the tombstone.                                                                          | **Structural test:** writers are only reachable through `withLiveProjectTx`.                                                                           |
| I10 | POSIX signals follow S1–S5.                                                                                                    | **Property test** P1/P2/P6: random interleavings and fake PGID reuse give zero signals after exit, and zero probes.                                    |
| I11 | No positive-PID signals and no ownership probes.                                                                               | **Structural test:** `process.kill` and `taskkill` appear only in the supervisor module.                                                               |
| I12 | The caller settles immediately, and nothing waits on cleanup.                                                                  | **Deterministic test** P3/P5 with `TestClock`.                                                                                                         |
| I13 | Papilot releases the anchor on every exit, and the outcome never claims an empty group.                                        | **Deterministic test** P4; **real-process tests** R5/R6.                                                                                               |
| I14 | Server death releases every group.                                                                                             | **Real-process test** R3.                                                                                                                              |
| I15 | Every compile request gets exactly one terminal reply, and every subscriber's terminal event equals the snapshot.              | Existing deterministic model test (kept).                                                                                                              |
| I16 | No sync filesystem calls in compile, publish or prune.                                                                         | **Structural test** (sync `fs` stubbed to throw).                                                                                                      |
| I17 | Every stamp field changes the stamp.                                                                                           | **Table test** P9.                                                                                                                                     |
| I18 | Unknown rules, hooks, programs or URL sources are never reused.                                                                | **Real fixtures** F3b, F5, F16.                                                                                                                        |
| I19 | Edits during a run never reach a client as current, backdated or not.                                                          | **Real fixture** F9 asserts the first reply.                                                                                                           |

---

## 5. Map of every finding

**Legend:**

- **E:** eliminated by the named design element; the regression test is named.
- **M:** moot because the mechanism is gone.
- **K:** kept as an existing fix in non-contested code (§9 confirms it still holds).

Revision 2 re-maps every item the review flagged as retired too early (R8). Those now carry regressions.

### 5.1 Review history (messages 3–15 and the latest review)

**Message 3** (`aa56de9e7c`)

| #       | Finding                                                                                                                                   | Disposition                                                                               |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1       | latexmkrc trust                                                                                                                           | K. Also: rc content in the stamp; shell escape gives always-rebuild.                      |
| 2, 3, 4 | SyncTeX symlink; line bounds; option injection                                                                                            | K                                                                                         |
| 5       | outline scope                                                                                                                             | K. Annotations scope mismatch: §9.                                                        |
| 6       | interrupt releases the semaphore while the process runs                                                                                   | E: unique generations make overlap harmless; immediate settle (§2.4). P5, R2.             |
| 7       | Windows kills only the leader                                                                                                             | E: `taskkill /T` while the handle is held, plus `possibleLeftover`; Job Object later. P7. |
| 8       | supersede race                                                                                                                            | K                                                                                         |
| 9       | stale PDF after `.bib`/figure/class/config edits                                                                                          | E: criterion C (D hashes, stamp). F2, F8, F13.                                            |
| 10–17   | WASM in SEA; snapshot/subscribe; deletion cleanup; concurrent clears; partial group patch; progress/cancel; doubled prefix; memory bounds | K. Deletion also gets the §3.2 tombstone.                                                 |
| 18      | artifact retention                                                                                                                        | E: §1.13 retention plus GC                                                                |

**Messages 4–7**

| Msg | #                            | Finding                                                                                                                                                                                                | Disposition                                                                                        |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| 4   | —                            | license notice                                                                                                                                                                                         | K                                                                                                  |
| 5   | A, B, D, E, F, G, I, J, K, L | startup data loss; lost annotation edits; unbounded numbers; supersede window; stuck building; progress buffer; swallowed delete errors; license shipping; detected rc re-enabled; cancel-idle success | K                                                                                                  |
| 5   | C                            | dependencies hashed after TeX (mid-build edit)                                                                                                                                                         | E: validate-then-publish (§1.10). F9.                                                              |
| 5   | H                            | pruning skipped on cancel                                                                                                                                                                              | E: abandoned generations retired; artifacts only from published runs; GC                           |
| 6   | 1                            | deleted dependency gives a stale PDF                                                                                                                                                                   | E: C2 (recorded file missing) + provenance (I6). F1.                                               |
| 6   | 2–7                          | stuck building; concurrent config edits; `latest` serves the wrong doc; rejection fixtures; memory bound test; delete hook                                                                             | K                                                                                                  |
| 7   | 1                            | symlink target / `..fig.png`                                                                                                                                                                           | E: raw recorded paths resolved by the OS; stat follows links; tree shape records link targets. F8. |
| 7   | 2                            | terminal-event races                                                                                                                                                                                   | K                                                                                                  |

**Messages 8–11**

| Msg | #       | Finding                                                                | Disposition                                                                                 |
| --- | ------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 8   | 1, 3    | dead actor; acknowledged cancel commits ready                          | K. The job token also guards commits (§1.11).                                               |
| 8   | 2       | live symlink retarget                                                  | E. F8.                                                                                      |
| 8   | 4       | root change                                                            | E: root in the stamp, V1, commit root check. F8 (root move with the same filename).         |
| 8   | 5       | case-insensitive path drops a dependency                               | M: no containment or case logic; paths are opaque. F8 on a case-insensitive volume.         |
| 8   | 6       | escalation stops on parent close                                       | E: anchor. R1, R3.                                                                          |
| 8   | —       | mailbox-only mutations; progress fiber; bounded bus; model determinism | K                                                                                           |
| 9   | 1, 4, 5 | shutdown strands replies; terminal overflow; model determinism         | K                                                                                           |
| 9   | 2       | first-time detection outside the mailbox                               | E: ensure is one actor step plus the tombstone check. P12.                                  |
| 9   | 3       | directory-symlink retarget; recorder dedupe                            | E: the walk follows directory links once; D stats follow links. F8.                         |
| 9   | —       | Windows settles before taskkill exits                                  | E: P7                                                                                       |
| 9   | —       | POSIX PGID reuse between probes                                        | E: S1/S2. P2.                                                                               |
| 10  | 1       | `symlink/..`; external link                                            | E: F8 (K2/K3/K4)                                                                            |
| 10  | 2       | old manifest versions stay valid                                       | E: strict, versioned manifest; a mismatch means no hit. P8.                                 |
| 10  | 3       | POSIX identity probing                                                 | E: S1–S5. P1, P2.                                                                           |
| 10  | 4       | Windows deadline semantics                                             | E: P7                                                                                       |
| 10  | 5       | delayed ensure recreates deleted state                                 | E: tombstone. P12.                                                                          |
| 10  | 6       | sync FS in production                                                  | E: I16                                                                                      |
| 10  | 7       | model accepts a wrong payload                                          | K                                                                                           |
| 11  | 1       | absolute external input                                                | E: in D, hashed. F8.                                                                        |
| 11  | 2       | symlinked root                                                         | E: canonical cwd in the stamp. F8.                                                          |
| 11  | 3       | old deletion removes the replacement's PDF                             | M: IDs never reused. Also unique generations and trash rename.                              |
| 11  | 4       | Windows kill can't settle                                              | E: I12. P7.                                                                                 |
| 11  | 5       | missing recorder data stays cacheable                                  | E: V6 gives unverifiable, never reused. F17, P8.                                            |
| 11  | 6       | descendant outlives the leader                                         | E: release kills the group; outcome is honest. R1, R5.                                      |
| 11  | 7       | cache hits hash large assets on the event loop                         | E: async hashing cached by full stat. P8 asserts no hashing when stats are unchanged.       |
| 11  | 8       | build-start transition in the model                                    | K                                                                                           |
| 11  | 9       | drive-relative path treated as absolute                                | E: an unambiguously unresolvable recorded path gives always-rebuild. P8 Windows path cases. |
| 11  | —       | strict manifest decode                                                 | E: P8                                                                                       |
| 11  | —       | prune batching                                                         | K                                                                                           |
| 11  | —       | net line reduction                                                     | E: §7, an honest estimate                                                                   |

**Messages 12–15**

| Msg | #    | Finding                                                               | Disposition                                                                   |
| --- | ---- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 12  | 1    | fractional-time FDB parse drops `.bib`                                | E: strict FDB parser kept with real fixtures; failure gives unverifiable. P8. |
| 12  | 2    | distribution exemption drops editable symlinks                        | M: no exemptions; distribution files are hashed like any input                |
| 12  | 3    | timeout hangs on inherited pipes                                      | E: `result` never waits on `close`. R1.                                       |
| 12  | 4    | in-flight ensure returns the previous config                          | M: IDs never reused. Also the tombstone.                                      |
| 12  | 5    | kpsewhich timeout, memoization, identity                              | M: no kpsewhich. The TeX Live database is located from the binary path.       |
| 12  | 6    | no wall-clock check in escalation                                     | M: no time-based safety                                                       |
| 12  | —    | mutations: non-canonical PWD; sync trash removal; exempting TEXMFHOME | M; K; M                                                                       |
| 12  | —    | ctime on chmod causes spurious rebuilds                               | E: ctime only invalidates the stat cache; sha256 decides                      |
| 13  | 1    | weak recorder validation                                              | E: strict parse (kept) plus manifest digests of the recorder files. F17, P8.  |
| 13  | 2    | ensure identity: same root, different contents                        | M plus the tombstone                                                          |
| 13  | 3, 5 | kpsewhich partial caching and its mutations                           | M                                                                             |
| 13  | 4    | UNC paths in the FDB                                                  | E: parser fixtures; unresolvable paths give always-rebuild. P8.               |
| 13  | —    | contracts test script                                                 | K                                                                             |
| 14  | 1    | truncated FDB accepted                                                | E: strict parser plus truncation fixtures; failure gives unverifiable. P8.    |
| 14  | 2    | concurrent ensures return null                                        | M: no counter                                                                 |
| 14  | 3    | contracts suite exits 1                                               | K                                                                             |
| 14  | —    | mutations: header-less FDB; delete-generation bump                    | E (fixture); M                                                                |
| 15  | 1    | FDB truncated before the producer rule                                | E: fixture, P8                                                                |
| 15  | 2    | timeout leaves a pipe-holding descendant                              | E: R1                                                                         |
| 15  | 3    | partial distribution-root memoization                                 | M                                                                             |
| 15  | —    | mutation between rules                                                | E: fixture                                                                    |

**Latest review** (`dd6c520afb`)

| #   | Finding                                                  | Disposition                                                                                       |
| --- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | HIGH: signals a reused process group                     | E: S1/S2/S5. P1, P2.                                                                              |
| 2   | HIGH: makeindex style via `.latexmkrc` gives a stale PDF | E: `INDEXSTYLE`, plus the `.ilg` style file in D, content-hashed. F4, including a restored mtime. |
| 3   | MEDIUM: explicit abort waits for cleanup                 | E: I12. P3.                                                                                       |
| 4   | MEDIUM: descendant test accepts natural exit             | E: R1 (30 s straggler; asserts it's gone within 200 ms)                                           |
| 5   | LOW: regular file accepted as a distribution dir         | M                                                                                                 |

Messages 1 and 2 were logistics, not findings.

### 5.2 Items the review asked to re-map

| Items                                                  | Revision 1 said             | Revision 2                                                                |
| ------------------------------------------------------ | --------------------------- | ------------------------------------------------------------------------- |
| M5.C, M6.1                                             | moot via latexmk            | E: validate-then-publish and C2. F1, F9.                                  |
| M11.5                                                  | moot (`-g`)                 | E: V6 gives unverifiable. F17.                                            |
| M12–M15 recorder/FDB items                             | moot                        | E: strict parser, truncation fixtures and recorder digests kept. P8, F17. |
| M11.7                                                  | moot                        | E: stat-cached async hashing. P8.                                         |
| M3.6–7, M9–M11 and M15 supervision items, latest 1/3/4 | eliminated, partly untested | E with regressions P1–P7, R1–R6                                           |

### 5.3 Revision-1 design review (`8d2ae6f193`)

| #   | Finding                                                                                                    | Revision-2 element                                                                                                                                      | Regression                                                 |
| --- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1   | BLOCKER: discovery race publishes stale; backdated edit defeats the trigger                                | validate-then-publish with full-stat (ctime) equality and racy hashing; retries; `current: false` (§1.10)                                               | F9 asserts the first reply's PDF text, plain and backdated |
| 2   | BLOCKER: absent-file lookups (`\IfFileExists`, `\openin`, `\input@path`, `\graphicspath` order)            | completeness criterion clause C3 (tree shape); per-engine guarantee table (§1.4–1.5)                                                                    | F10                                                        |
| 3   | BLOCKER: `-g` can't recover an interrupted dir; no output provenance                                       | seeds are accepted generations only; outputs removed from the clone (§1.6)                                                                              | F14, F1                                                    |
| 4   | HIGH: metadata hides content changes; `.ist` with restored mtime; opaque `add_cus_dep`; biber over HTTP    | sha256 over D, cached by full stat; `.ilg` styles in D; coverage classification (§1.5)                                                                  | F15, F4, F16, F3b                                          |
| 5   | HIGH: lock ends before publication; quarantine reuses a writable path                                      | unique generations; stage → hash staged bytes → idempotent install → live commit; row keyed by document with stamp; per-run logs (§1.11)                | P11, F19                                                   |
| 6   | HIGH: anchor exit ≠ group gone                                                                             | release on every exit; honest outcome; unique generations isolate writers; libuv single-reaper assumption stated; Windows `possibleLeftover` (§2.3–2.7) | R5, R6, P4, P7                                             |
| 7   | HIGH: root change under the same ID; delete commits before the hook; annotation liveness outside the actor | tombstone checked in every write transaction; live-root check at ensure, commit and read; job tokens (§3.2)                                             | P12, F8                                                    |
| 8   | MEDIUM: recorder regressions retired too early                                                             | recorder digests in the manifest; truncation fixtures kept; re-mapped (§5.2)                                                                            | F17, P8                                                    |
| 9   | LOW: line-budget units                                                                                     | physical lines throughout; an estimate, not a promise (§7)                                                                                              | —                                                          |

---

## 6. Test strategy

### 6.1 Real MacTeX fixtures

These run on POSIX CI where TeX is present and are skipped when `latexmk` is missing. Each goes through `ManuscriptService.compile`. They assert:

- whether TeX ran: a hit vs a `Run number` transcript;
- the artifact key: same or new;
- `current`;
- the PDF text, via the existing PDF reader.

The fixture project also checks that nothing outside the active generation and `artifacts/` was written.

| ID  | Fixture                                                                                                                                                                                                                                                                     | Assertions                                                                                                                                                                                                                               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | plain + `\include` from a subdirectory + image                                                                                                                                                                                                                              | first build succeeds (G6); unrelated **edit** is a hit (no TeX); unrelated **add** rebuilds; chapter edit gives the new text; image delete runs TeX, which errors, and the old PDF is **not** returned as current (R3); restore rebuilds |
| F2  | BibTeX: two `.bib` files and a local `.bst`                                                                                                                                                                                                                                 | cited edit, uncited edit and `.bst` edit each give correct text                                                                                                                                                                          |
| F3  | Biber, local data plus `.bbx`/`.cbx`                                                                                                                                                                                                                                        | edits give new text                                                                                                                                                                                                                      |
| F3b | Biber with an `http://127.0.0.1` data source from an in-test server                                                                                                                                                                                                         | coverage always-rebuild; a changed response appears on the next compile                                                                                                                                                                  |
| F4  | makeindex with `-s layout.ist` set in `.latexmkrc`                                                                                                                                                                                                                          | builds with the external out dir; a style edit changes the index; a style edit with **mtime restored** also changes it                                                                                                                   |
| F5  | glossaries recipe (`glossaries_latexmkrc`)                                                                                                                                                                                                                                  | coverage always-rebuild; a definition edit shows up                                                                                                                                                                                      |
| F6  | LuaLaTeX + fontspec + makeindex; Lua `io.open` of a data file                                                                                                                                                                                                               | a data edit gives the new text                                                                                                                                                                                                           |
| F7  | small generated thesis                                                                                                                                                                                                                                                      | cold build; hit (same key, no TeX); section edit as one seeded `-g` run; seed generation byte-identical afterwards                                                                                                                       |
| F8  | paths: image symlink retarget; ancestor dir retarget; `alias/../x.tex`; absolute external input; symlinked workspace root; case-insensitive volume; **root moved to a tree with the same filename** during a build                                                          | correct text each time; a result from the old root is never committed as current                                                                                                                                                         |
| F9  | discovery race: first build, then a newly added `\input`. TeX reads `sub.tex` and loops on `\IfFileExists{go.flag}` (bounded by `\pdfelapsedtime`); the test edits `sub.tex` OLD→NEW, then creates `go.flag`. Variants: plain edit; edit with mtime restored to 1700000000. | **The first reply** has PDF text NEW, or is `current: false`. It is never OLD and current.                                                                                                                                               |
| F10 | absent lookups: `\IfFileExists`, `\openin` and `\input@path` targets created later; `\graphicspath{{first/}{second/}}` with `first/fig.pdf` added; local `lipsum.sty` added                                                                                                 | the next compile shows the new file                                                                                                                                                                                                      |
| F11 | sticky failure: a missing package fails; the package is then added to the project                                                                                                                                                                                           | rebuild succeeds; the failed generation was never a seed                                                                                                                                                                                 |
| F12 | abort mid-pass, then recompile                                                                                                                                                                                                                                              | new generation from the accepted seed; valid PDF; no TeX processes from the aborted group remain                                                                                                                                         |
| F13 | stamp: engine switch; rc edit; kpathsea env change; root move; TeX Live database touched (fake TL layout)                                                                                                                                                                   | empty generation each time                                                                                                                                                                                                               |
| F14 | killed after TeX writes PARTIAL to a generated input and before COMPLETE                                                                                                                                                                                                    | next compile shows COMPLETE                                                                                                                                                                                                              |
| F15 | same-size edit with mtime restored                                                                                                                                                                                                                                          | rebuild with the new text                                                                                                                                                                                                                |
| F16 | `add_cus_dep` rule reading a computed aux filename                                                                                                                                                                                                                          | always-rebuild; new content on every compile                                                                                                                                                                                             |
| F17 | recorder tampering in the accepted generation: delete `main.fls`; remove the `sub.tex` entry from the FDB; then edit `sub.tex`                                                                                                                                              | the next compile rebuilds and shows the edit; seeding falls back to an empty generation                                                                                                                                                  |
| F18 | seeding guard: an un-rewritten clone of a read-only seed run with `-g`                                                                                                                                                                                                      | the run fails and the seed is unchanged. A rewritten clone leaves the seed byte-identical.                                                                                                                                               |
| F19 | two runs with identical PDF and SyncTeX bytes but different log output                                                                                                                                                                                                      | same K; two different per-run logs                                                                                                                                                                                                       |

### 6.2 Deterministic tests (no TeX)

These use an injected fake child, kill and taskkill, `TestClock`, fake filesystem stats and a fake host.

| ID  | Test                                                                                                                                                                                                                                                                                           | Kills mutation                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| P1  | exit event, then every timer fires: zero kill calls                                                                                                                                                                                                                                            | drop the S1 unreaped check                                                                                     |
| P2  | fake "group gone, ID reused" (probe would succeed): no signals after exit and no probe calls                                                                                                                                                                                                   | probe-based escalation                                                                                         |
| P3  | `outcome` never resolves, yet the interrupt, cancel and timeout replies arrive (timeout at the deadline)                                                                                                                                                                                       | caller awaits `outcome` or `close`                                                                             |
| P4  | anchor ignores release: one SIGKILL to `-pgid` at D1, `possibleLeftover` at D2. Anchor killed externally: stdin still closed.                                                                                                                                                                  | no fallback; false "gone"; no release after an external kill                                                   |
| P5  | abort, then compile the same document: new generation starts immediately; the old one is never seeded or reused                                                                                                                                                                                | waiting on cleanup; reusing the work dir                                                                       |
| P6  | signal requested from a microtask after another child's exit: deferred to a timer and re-checked                                                                                                                                                                                               | synchronous signalling                                                                                         |
| P7  | Windows: taskkill never exits; leader alive at the deadline gives `possibleLeftover`; leader exit with taskkill failed gives `possibleLeftover`; no taskkill after leader exit                                                                                                                 | taskkill after exit; false success; waiting on `close`                                                         |
| P8  | criterion and coverage, property-based: random manifests, stamps, recorder files (fractional times, quoted and UNC paths, truncated before and between rules, header-less, garbage), Windows drive-relative paths, walk results over the bound. Also: no hashing when every stat is unchanged. | any hit on invalid input; dropping a C clause; trusting `(size, mtime)` without ctime; hashing unchanged files |
| P9  | stamp: one case per field                                                                                                                                                                                                                                                                      | dropping any stamp field                                                                                       |
| P10 | validation V1–V6, property-based: any pre/post difference in stamp, root, tree shape, recorded-file stat or racy hash gives not current; retry count; the third failure gives `current: false` with the accepted generation unchanged                                                          | publishing on a V failure; seeding a retry from a rejected attempt                                             |
| P11 | publication: the generation's PDF is replaced during staging, and the served bytes still hash to K; install is idempotent; a crash after install and before commit leaves an adoptable artifact that GC removes when it's unreferenced                                                         | hashing before the copy; non-idempotent install                                                                |
| P12 | lifecycle: commit after delete is refused (tombstone); commit after a root change is refused; annotation create paused across a delete is rejected; ensure for a deleted project returns `null`                                                                                                | missing tombstone check; root not checked at commit                                                            |
| P13 | retries are bounded: inputs keep changing, so exactly 3 attempts, then `current: false`                                                                                                                                                                                                        | unbounded retries; reporting current                                                                           |
| P14 | seeding: the rewrite leaves a seed reference, so an empty generation is used; an FDB digest mismatch gives an empty generation; only an `AcceptedGeneration` can seed                                                                                                                          | seeding from unverified or rejected generations                                                                |

### 6.3 Real-process POSIX tests (sh only; Linux and macOS CI)

| ID  | Test                                                                                                                                                                         | Kills mutation                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| R1  | job exits 7, leaving a TERM-ignoring `sleep 30` grandchild that holds stdout. Status is `7`; the grandchild is gone ≤ 200 ms after the status (2 s test bound).              | skip release; wait for natural exit                          |
| R2  | release at 200 ms of a long job: all members gone ≤ 100 ms                                                                                                                   | watcher not reading the dup'd stdin                          |
| R3  | a helper Node process starts an anchor and is SIGKILLed: group gone ≤ 500 ms                                                                                                 | no parent-death handling                                     |
| R4  | job SIGTERMs its own group: anchor reports `143` and keeps leading                                                                                                           | anchor without `trap ''`                                     |
| R5  | job starts a `setsid` grandchild and exits 0: outcome has `possibleLeftover: false`, makes **no** claim about the escaped process, and that run's generation is never seeded | outcome claims "group gone"; seeding an abandoned generation |
| R6  | anchor SIGKILLed from outside while the job runs: Papilot releases, the watcher kills the job, and the outcome reports `possibleLeftover: true`                              | no release after an external kill                            |

### 6.4 Mutation checklist for the implementation round

Each mutation below must fail at least one test. The implementer reports the table.

| Mutation                                                        | Must be caught by              |
| --------------------------------------------------------------- | ------------------------------ |
| drop `INDEXSTYLE`                                               | F4                             |
| drop `.ilg` style files from D                                  | F4                             |
| drop the subdirectory mirror                                    | F1, F7                         |
| drop C3 (tree shape)                                            | F10                            |
| use `(size, mtime)` in place of full stat                       | F15, F9 backdated              |
| publish before validation                                       | F9                             |
| seed from the last generation in place of the last accepted one | F14, F11                       |
| keep the clone's `main.pdf`                                     | F1                             |
| skip the FDB rewrite                                            | F18                            |
| skip read-only on accept                                        | F18                            |
| hash the generation instead of the staging dir                  | P11                            |
| commit without the tombstone or root check                      | P12, F8                        |
| treat `cusdep` as exact                                         | F16                            |
| treat a URL data source as exact                                | F3b                            |
| hash only the PDF, not the SyncTeX                              | P11 with a SyncTeX-only change |

---

## 7. Simplicity

Physical lines (`wc -l`) throughout. Today compiler.ts has 1,487 and ManuscriptService.ts 3,176, for **4,663** (4,340 non-blank).

| Remove or replace                                                            | Physical lines today | Replacement (estimate)                                                                                                                                                                                            |
| ---------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compiler.ts:402-717` process-tree termination                               | 316                  | supervisor: anchor, POSIX, Windows, outcome. ~190                                                                                                                                                                 |
| `compiler.ts:786-971` path containment, kpsewhich, distribution roots        | ~186                 | 0                                                                                                                                                                                                                 |
| `compiler.ts:972-1226` `collectBuildDependencies`                            | ~255                 | recorder: strict FDB parser (kept), `.ilg`, effective config, coverage. ~220                                                                                                                                      |
| `compiler.ts:1227-1487` `compileLatex`                                       | 261                  | `startLatexmk`: argv, env, classify. ~140                                                                                                                                                                         |
| (new)                                                                        | —                    | generation seeding (clone, rewrite, verify, drop outputs, mirror, read-only): ~110. Input state (walk, stat cache, racy hashing, criterion, validation): ~220. Stamp (PATH lookup, TeX Live database, env): ~100. |
| `ManuscriptService.ts:154-551` manifest, stat stamps, config hash, freshness | 398                  | manifest store and hit glue ~120                                                                                                                                                                                  |
| `ManuscriptService.ts:1226-1282` ensure with retries and identity            | 57                   | ~35                                                                                                                                                                                                               |
| `ManuscriptService.ts:1647-1930` `tryStartPending`                           | 284                  | compile job (seed → run → validate → retry) ~200                                                                                                                                                                  |
| `ManuscriptService.ts:2002-2427` runner exit and post-processing             | 426                  | publication (stage, install, commit, retire) ~180                                                                                                                                                                 |
| lifecycle generation map                                                     | ~25                  | `withLiveProjectTx` ~30                                                                                                                                                                                           |

**Estimate:**

| Part                                                        | Lines                                          |
| ----------------------------------------------------------- | ---------------------------------------------- |
| latex package: the 469 kept lines of compiler.ts + ~980 new | ~1,450                                         |
| ManuscriptService.ts: the ~1,986 kept + ~565 new            | ~2,550                                         |
| **Total**                                                   | **≈ 4,000 physical** (≈ 3,700 non-blank), −14% |

This is an estimate with ±10% uncertainty, not a promise. Revision 1's 3,500 used non-blank removals against a physical total and didn't include validation.

The bigger reduction is in risk surface. These all go: kpsewhich, path canonicalization and containment, the distribution exemption, the 2.5 s escalation window, the generation counter, the ensure retries, and every mutable reused directory. About 1,000 lines of recorder and kpsewhich tests are replaced by §6. The existing FDB fixtures stay as parser inputs.

The ~514 lines of SyncTeX, anchors and snapshot code in ManuscriptService.ts (`:2663-3176`) are outside this scope. Splitting them out is a sensible follow-up.

---

## 8. Open questions

Only questions that change the design are listed.

1. **Search-root scope and walk bound.** The workspace root, with a bound of 50,000 entries; above it, results are `current: false`. A T3 project can be a code repository with a `paper/` directory and a large `node_modules`. S9: 11,834 entries take 185–203 ms warm and 5.2 s cold on this disk image. The alternatives:
   - excluding dependency-cache directories is a heuristic, and violates C3 in principle;
   - using T3's workspace file index or watcher in place of a walk.

   **Recommendation:** ship the workspace root plus the bound, measure on real T3 projects, and revisit with T3's index.

2. **Cost of the tree-shape clause.** Any add, remove or rename under the roots rebuilds, about 1.7 s on the thesis. Narrowing the clause to the document's directory would miss `../` probes. **Recommendation:** keep the workspace root.
3. **Glossaries in always-rebuild.** The TeX Live `glossaries_latexmkrc` recipe could be allowlisted once a fixture proves its cus-dep inputs are generated only. **Recommendation:** not in Phase 1.
4. **Errored results are never accepted.** Documents with persistent errors rebuild on every compile, about 1.7 s on the thesis. **Recommendation:** keep this, consistent with today and with Papilot 0.15.
5. **Windows.** A Job Object helper is needed for a tree-wide guarantee, and Windows CI must confirm that `ctime` is NTFS ChangeTime. **Recommendation:** gate both on Windows CI. Phase 1 reports `possibleLeftover`.
6. **Migration:** forward-only `004`, or a squash before first release. **Recommendation:** forward-only.
7. **`current: false` on the wire.** Add `current: boolean` and `staleReason` to `ManuscriptBuild` in `@papilot/contracts`. Clients show the PDF with a "may be out of date" banner and recompile on the next save. **Recommendation:** yes, in Phase 1.

---

## 9. Non-contested areas

This is a static review of the rest of the branch, unchanged from revision 1 except that annotation liveness moves into §3. Items marked "spot-checked" were confirmed by hand.

**Sound:**

- **Annotations:** `BEGIN IMMEDIATE` read-modify-write, `RETURNING` clears, whole-patch validation, single-transaction cleanup.
- **`ManuscriptEvents`:** bounded queues, progress dropped first, resync marker.
- **Artifact routes:** auth before lookup, ranges, streaming.
- **Server integration:** inventory failure deletes nothing; the delete hook surfaces errors.
- **Licensing:** MIT notices; `synctex.wasm.LICENSE` ships with dist, CLI and SEA.

**Needs attention:**

1. **Medium:** `NormalizedRect` and SyncTeX `x`/`y` accept non-finite numbers (`contracts/src/compile.ts:4-9`, spot-checked). `JSON.stringify` turns them into `null`, which then breaks `annotations.list`, `manuscript.get` and `subscribe` for the whole project. Use `Schema.Finite` with 0..1 bounds.
2. **Medium: scope mismatch** (spot-checked). `annotations.list` requires `orchestration:read` (`scopes.ts:75`), but `manuscript.get`/`subscribe` return the same annotations under `filesystem:read` (`:64-65`). `problems` and `log` sit under `orchestration:read`. The HTTP PDF/SyncTeX routes use `orchestration:read`, while the SyncTeX RPCs need `filesystem:read`.
3. **Medium: snapshot vs deltas.** The snapshot is filtered to one document (`ManuscriptService.ts:2698-2701`, spot-checked), but `annotations_replaced` carries the whole project.
4. **Medium: synchronous work outside the compile path:**
   - `withSynctexIndex` re-parses on every call, three times per `captureAnchor`;
   - the outline is rebuilt synchronously per snapshot;
   - `readPdfPageSizes` inflates without a cap;
   - `listRepositoryDocuments` is unbounded.
5. **Low:**
   - `notifyProjectCreated` runs a synchronous inspection inside T3's `create`;
   - `updateSettings` has no transaction;
   - there are two scope registries;
   - `phase1-backend-api.md:85,87` is stale. It still describes `.fls`/`.fdb_latexmk` dependency validation.
6. **Dead code:**
   - `latex/src/bib.ts` (1,012 lines, a diverged copy);
   - most of `notes.ts`;
   - `parseSynctex`;
   - `sourceExcerpt`, which has no path check;
   - unused contract exports.

---

## Appendix: spike reproduction

The spikes ran in a scratch directory outside the repo; none are committed. `gen.py` builds the thesis fixture (§1.9). A helper `lmk OUTDIR [args]` runs latexmk with the production flags, from the fixture directory, with out-dir subdirectories pre-created.

**Revision 1** (fixtures A–K, T): A1 `\include` subdirectory under `-file-line-error`; A2–A8 tracking and failure stickiness; B BibTeX; C Biber; D makeindex `-s` via rc (D3 untracked style; not found without `INDEXSTYLE`); E glossaries; F LuaLaTeX; G mid-run edits; H shadowing; I kill mid-run; K `alias/..` and external input. Anchor experiments are in §2.1.

**Revision 2:**

| Spike | Steps                                                                                               | Result                                                                                                                                                     |
| ----- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1    | cold build of the thesis in `gA`, then rerun                                                        | 6.5–6.9 s, 4 pdflatex + 3 bibtex + 3 makeindex; rerun up-to-date in 0.13 s                                                                                 |
| S2    | clone `gA` to `gB` and run with `-outdir=gB`                                                        | `cp -c` 22 ms, `cp` 53 ms; rules embed `gA` paths, so 3.2 s of reruns                                                                                      |
| S3    | clone and rewrite `gA` to the new path in the FDB                                                   | no change: 0.13 s up-to-date. Section edit: incremental 1.77 s, `-g` 1.70 s. `.bib` edit: 1.57 s / 2.17 s. `gA` stat-identical; no `gA` references remain. |
| S4    | clone without rewrite + `-g`; clone with the FDB deleted; clone with all latexmk state deleted      | the first two **ran bibtex and makeindex on `gA` paths and modified `gA`**; the third took 3.0 s (2 pdflatex) and left `gA` untouched                      |
| S5    | seeded clone: rewrite, drop `.fls` and `.log`                                                       | no change, no `-g`: 0.13 s. No change, `-g`: 1.64 s. Section edit, `-g`: 1.66 s with the edit in the PDF.                                                  |
| S6    | read-only `gA`, un-rewritten clone, `-g`                                                            | exit 12 (writes refused); `gA` not modified                                                                                                                |
| S7    | same-size edit, then `touch -t 202311141313.20`                                                     | mtime 1699938800; ctime advanced to the edit time                                                                                                          |
| S8    | LuaLaTeX reads `data.txt` via `io.open`, with no wrapper                                            | `data.txt` in the `.fls`; an edit triggers a rerun with NEW (`luatex-core.lua` calls `kpse.record_input_file`)                                             |
| S9    | Node walk with lstat; stat and sha256 of the thesis's recorded paths                                | 274 entries: 4.2 ms warm, 11.6 ms cold. 11,834 entries: 185–203 ms warm, 5.2 s cold. 322 recorded paths: stat ≈1 ms; sha256 of 53 MB in 23–49 ms.          |
| S10   | seeded clone with `main.pdf`, `main.synctex.gz`, `.blg` and `.ilg` also removed, `-g`, section edit | 1.75 s; fresh PDF with the edit, and fresh SyncTeX                                                                                                         |
