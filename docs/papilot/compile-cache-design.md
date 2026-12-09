# Compile cache, process supervision and project lifecycle: Phase 1 redesign

Status: **revision 4, for design review. Intended as the last design round.** Everything still open is listed in §1.17 (residuals) and §8 (open questions), each with the implementation test that settles it.

| Revision | Commit       | Review outcome                      |
| -------- | ------------ | ----------------------------------- |
| 1        | `8d2ae6f193` | "needs revision" (§5.3)             |
| 2        | `8de2e323c0` | "needs revision, converging" (§5.4) |
| 3        | `3ecda7bc6e` | "needs revision": E1–E5 (§5.5)      |

This revision folds in decisions E1–E5 and deletes what they make unnecessary. One part of E1 can't be built as written: **since TeX Live 2026, kpathsea ignores `openin_any`** (S17). The rule that the snapshot is the whole readable universe is therefore enforced by checking every recorded read, and the residuals of that choice are pinned by tests (§1.6, §1.17). No production code is changed by this document.

Branch `papilot/phase1-backend-v2`, based on `dd6c520afb`. Scope: the compile build cache, compile process supervision, and project ensure/delete races in `papilot/packages/latex/src/compiler.ts` and `papilot/server/src/services/ManuscriptService.ts`. Every scenario in the review history is an acceptance case (§5).

Measurement environment: latexmk 4.87, TeX Live 2026 / MacTeX (kpathsea 6.4.2), macOS 26, APFS, Node 26.14.0. Production flags: `-norc [-r rc] -pdf|-lualatex|-xelatex -outdir=… -jobname=… -recorder -synctex=1 -interaction=nonstopmode -no-shell-escape -f -file-line-error ./main.tex`.

Labels: `A1`…`K4` revision-1 spikes; `S1`…`S21` later spikes (S17–S21 are new); `R1`…`R8` the reviewer's reproductions of revision 1; `B1`…`B3` the blockers against revision 2; `E1`…`E5` the decisions on revision 3.

## 0. Decision summary

1. **Standard.** Papilot rebuilds whenever a real dependency changes and never serves a stale result as current. It may rarely rebuild when nothing relevant changed. An unnecessary rebuild is acceptable; a stale result is not.
2. **Frozen snapshot.** Every build runs against `gen/<id>/`: `src/` is a clone of the project, and `ext/<i>/` is a clone of each declared external folder. Both are taken when the build starts, with symlinks resolved into copies, `.git` and `node_modules` excluded, and bounds of 50,000 entries and 1 GiB.
3. **The snapshot is the whole readable universe (E1).**
   - A build may read only its generation and the TeX installation.
   - `openin_any=p` can't enforce that: kpathsea 6.4.2 made it a no-op, and absolute and `../` reads succeed under it in pdfTeX, LuaTeX, bibtex and biber (S17).
   - Instead, check **U** classifies every recorded read: the `.fls` plus all FDB sources, which cover bibtex/biber data, Lua `io.open` and the TeX file primitives. Any read outside the universe fails the compile, with the path and a hint to declare its folder.
   - The child environment is sanitized, so Papilot alone sets the search paths.
4. **Evidence comes from the frozen tree (E2).** Dependency hashes and tree shapes are computed from `gen/<id>/` after cloning, and the post-run check compares the live tree against them. The pre-clone live walk W is gone. An out-of-band test gate makes F20 deterministic.
5. **Reuse criterion C:** an unchanged stamp; every recorded dependency with the same `(sha256, mtime in whole seconds)`; unchanged tree shapes. The same check, run right after a build against that build's own manifest, decides `current: true` versus an immediate recompile.
6. **Seeds are a fixed list of names (E3).**
   - A seeded build receives only `<job>.{aux,toc,lof,…,bbl,ind}`, the chapter `.aux` files that `<job>.aux` names, and the rewritten FDB. So a removed producer leaves nothing behind, and hygiene is deleted.
   - Two LaTeX-inherent differences from a cold build remain: documents with two aux fixed points, and `\includeonly`. Each is pinned by a test (S19).
7. **Installation identity (E5).** The probe is separate `kpsewhich` commands. Its memo is invalidated by:
   - resolver and engine identity;
   - every candidate `texmf.cnf`, including missing ones;
   - the TeX Live database and `ls-R`;
   - the effective map files.

   `TEXMFHOME`, `TEXMFVAR` and `TEXMFCONFIG` and the font directories are fingerprinted into the stamp. Fontconfig and biber configuration candidates are hashed.

8. **Opaque recipes (E4)** build cold. Their post-run check compares the whole snapshot (names, content, mtime) and every declared folder. Opacity discovered after a seeded run reruns cold from the same snapshot.
9. **Writers (D5)** are unchanged on POSIX. **Windows never seeds** until a Job Object gives tree-wide proof.
10. **Lifecycle (D6)** is unchanged: a host lease under T3's project lock. The inspected root is now persisted on `paper_projects` and rechecked under the lease.
11. **Publication.**
    - Each artifact key has its own row (path map, page metadata).
    - Resolve-and-pin is atomic with respect to retirement.
    - A pin is released when its stream ends or is cancelled.
    - 410 comes only after the last reader is done.
12. **Size:** about 4,350 physical lines against 4,663 today (−7%, ±10%), an estimate that revision 3 understated (§7).

---

## 1. Compile cache

### 1.1 Standard

User value, in order:

1. **Never a stale result presented as current.**
2. **Edits cost what they require.** A changed chapter reruns from converged aux state, not from a cold build.
3. **Unchanged projects compile almost instantly**, including after a restart.
4. **Editing unrelated files doesn't rebuild.**

A **real dependency** is any file a build tool read or looked up, the compile configuration, or the TeX installation. Papilot rebuilds whenever one changes. It may rarely rebuild unnecessarily: a new file in the project always rebuilds once.

### 1.2 How the model got here

The current branch tries to _prove_ a previous PDF reusable by parsing recorder files with its own path logic and a kpsewhich distribution exemption, fingerprinting by `(size, mtime)`. Every edit is a cold build, because build directories are keyed by a pre-build tree hash (`ManuscriptService.ts:1793-1794`).

| Rev | Model                                                                                 | What review found                                                                                                                                                                                                                                                                        | Fixed by                                                                    |
| --- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 1   | latexmk's "nothing to do" is the hit; one mutable work dir                            | R1 mid-run edits; R2 absent lookups; R3 partial state, no provenance; R4 `(size, mtime)`-hidden edits, opaque rules; R5 hash/copy race; R6 anchor exit ≠ group gone; R7 lifecycle; R8 recorder tampering                                                                                 | criterion, snapshot, seeds, staged publication, anchor, lease               |
| 2   | criterion; seeded generations; validate the _live_ tree                               | B1 lookup target created and removed mid-build; B2 leftover `oldflag.tex` in the seed; B3 `\pdffilemoddate`; opaque recipes; writers; lifecycle                                                                                                                                          | D1–D6                                                                       |
| 3   | criterion over a frozen snapshot; seeds with hygiene; state keyed by a pre-clone walk | E1 reads outside the snapshot (absolute paths, outward links, linked VCS dirs) stayed live; E2 the walk raced the clone; E3 hygiene was a heuristic over an unbounded seed; E4 opaque recipes compared only D; E5 probe, mtime fidelity, root, Windows seeding, per-key metadata, bounds | §1.6 universe, §1.4/§1.5 frozen evidence, §1.7 seed list, §1.9, §1.8, §1.12 |

Revision 4 deletes from revision 3:

- the live walk W and its use as evidence;
- hygiene and its tests;
- symlinks from the snapshot into the live tree, whether VCS directories, verbatim links or rewritten links;
- the "recorded absences" clause, which C3 and the stamp now cover;
- user directories from kpathsea environment variables as search roots, since the environment is sanitized;
- every out-of-snapshot dependency class except the installation.

### 1.3 Options

| Option                                             | Edit unrelated file | Absent lookups                                     | Mid-build edits   | Verdict                        |
| -------------------------------------------------- | ------------------- | -------------------------------------------------- | ----------------- | ------------------------------ |
| (a) hash the whole workspace                       | rebuild             | ✓                                                  | needs freezing    | rejected: breaks requirement 4 |
| (b) latexmk verdict, stable dir (revision 1)       | hit                 | ✗ (R2)                                             | ✗ (R1)            | rejected on evidence           |
| (c) record failed lookups                          | hit                 | partial: kpathsea debug only, blind to biber, Perl | needs freezing    | rejected                       |
| (d) revision 2: criterion + validate the live tree | hit                 | ✓ in the project                                   | ✗ (B1)            | superseded                     |
| **(e) criterion + frozen snapshot + universe**     | **hit**             | ✓ in the generation                                | ✓ by construction | **chosen**                     |

### 1.4 Reuse criterion C

The last clean result for a document is reused exactly when all of these hold. Anything Papilot can't establish counts as a change.

1. **C1:** the **compile stamp** is unchanged (§1.8).
2. **C2:** every entry of the **recorded dependency set D** has the same state.
3. **C3:** the **tree shape** of the project and of every declared folder is unchanged.

**D** is the union of every source of every rule in the run's FDB, minus files generated in the generation. That covers:

- TeX's `-recorder`, including the file primitives `\pdffilemoddate`, `\pdfmdfivesum`, `\pdffilesize`, `\filemoddate` and `\mdfivesum` (S17), and LuaTeX `io.open` (S8);
- latexmk's parsing of the bibtex/biber logs and of the LuaTeX log's font list.

D also always includes two kinds of snapshot file that the tools read without recording:

- the font files inside the snapshot (`.otf .ttf .ttc .otc .pfb .pfa .afm .tfm .vf .enc .map`), because XeTeX records no font (S14, S17);
- `biber.conf` in the document directory, because biber reads it unrecorded.

**Entries.**

- **Snapshot entries** are files under `src/` or `ext/<i>/`. They're stored as `src:<rel>` or `ext:<i>:<rel>` and compared with the same path in the live project or folder. Their state comes from the **frozen copy**, which is what TeX read (E2).
- **Installation entries** are stored as absolute paths. They're hashed live after the run and must also pass the ctime rule (§1.11), because they can't be frozen.

**State** is `(sha256, mtimeS)`, where `mtimeS` is the modification time in whole seconds. That's the only resolution at which TeX can observe mtime:

- `\pdffilemoddate` and `\filemoddate` print seconds;
- LuaTeX `lfs` returns integer seconds.

A touch that moves mtime by a second or more counts as a change, which keeps `\pdffilemoddate` correct (B3). Content changes are caught by sha256 whatever the mtime.

**Tree shape** is the sorted list of `(relative path, kind)` pairs from a walk that follows symlinks, treats a link that doesn't resolve as absent, and skips excluded names (§1.5).

- Scratch names (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `*~`, `.#*`, `#*#`, `.*.sw?`, `4913`, `*___jb_tmp___`, `*___jb_old___`, `.~lock.*#`) are cloned but left out of the shape. A scratch file TeX reads is in D anyway.
- The frozen shape is computed by walking `gen/<id>/src/` and `ext/<i>/` after cloning. The live shape comes from walking the project and folders with the same function.

**Stat cache.** It maps a live file's full stat `(dev, ino, size, mtimeNs, ctimeNs, mode)` to its sha256, so unchanged live files aren't rehashed.

- An entry whose mtime or ctime was within 2 s of the moment it was hashed is _racy_ and is always rehashed, as git does.
- ctime can't be set by `touch` (S7).
- Live stats are never evidence for anything else.

### 1.5 The frozen snapshot

```
<stateDir>/papilot/builds/<projectId>/docs/<docKey>/
  gen/<genId>/src/      clone of the project root
  gen/<genId>/ext/<i>/  clone of declared external folder i
  gen/<genId>/out/      latexmk -outdir. Read-only once the generation can seed.
  artifacts/<K>/        immutable main.pdf + main.synctex.gz. K = sha256 of the staged bytes.
  logs/<runId>.log      one per run, bounded
<stateDir>/papilot/trash/   generations and artifacts being deleted
```

`genId` is 32 random hex characters and never reused.

**Taking the snapshot.** One recursive walk of each source root (the project root, then each declared folder) creates the clone as it goes:

1. **Directories** are created. **Regular files** are copied with `copyFile(…, COPYFILE_FICLONE)`: a `clonefile` on APFS, a reflink on btrfs/XFS, a copy elsewhere. Then `utimes` sets the source's mtime **truncated to whole seconds**.
   - **Fidelity:** the frozen mtime equals the source's at whole-second precision on every path, and C2 compares at that precision.
   - Directory `clonefile` and `cp -c` keep exact nanoseconds. Node `fs.cp({ preserveTimestamps })` and `copyFile` followed by a float `utimes` were off by −91 to +205 ns (S18). That can carry an mtime of `X.9999999` into the next second, so neither is used as is.
2. **Symlinks are resolved.** The clone holds a copy of whatever the link resolves to, file or directory, wherever the target lives. TeX opens a link by its in-tree name, so the recorder can't tell that the bytes came from outside the project; a resolved copy makes that read frozen.
   - A directory whose `(dev, ino)` is already on the current walk path is a cycle. It fails the compile, naming the link.
   - A link that doesn't resolve is skipped (absent).
3. **Excluded at any depth unless declared (§1.6):** `.git`, `.hg`, `.svn`, `.jj`, `node_modules`. They aren't cloned and aren't in the shape, so TeX can't see them.
4. **Bounds:** 50,000 entries and 1 GiB of file bytes per snapshot, counted after resolving links, across the project and all folders. Exceeding either stops the walk and fails the compile with an actionable error naming the three largest directories, for example "open the paper directory as its own project".
5. **Frozen walk.** Once cloning finishes, Papilot walks `gen/<id>/src/` and `ext/<i>/`, recording names, kinds, mtimeS and size. That walk alone gives the frozen shape (C3) and the files whose bytes are hashed for D after the run (E2).

**Cost on this machine:**

- Per-file clone: 63–174 ms for the thesis and 1.0–2.1 s for 8,902 entries (S11, Node `fs.cp` with FICLONE: the same syscall per file).
- Frozen walk: like any walk, 4.2 ms for the thesis and 185–203 ms for 11,834 entries (S9).
- A native directory `clonefile` would cut cloning to 58–71 ms for 8,902 entries, but it copies excluded directories and links verbatim (§8.1).

**Disk.** On APFS, btrfs and XFS, clones share blocks. On ext4 and NTFS every snapshot is a full copy. With one clean generation, one in flight and one being deleted, a project can use about 3× its size: about 150 MB for the 51 MB thesis, and 3 GiB at the byte bound.

**Failure and cancellation.** If the snapshot or the run fails for any reason (bound, `ENOSPC`, `EIO`, cancel, supersede, shutdown):

- the generation is renamed into `trash/` (a rename needs no space) and deleted asynchronously;
- no row references it;
- `ENOSPC` is reported as "not enough disk space to copy the project (N MB needed)";
- startup GC empties `trash/` and deletes generations no row references.

**Running against the snapshot.**

- latexmk runs with cwd `gen/<id>/src/<docdir>`, `-outdir=gen/<id>/out` and the environment in §1.6.
- FDB source paths for project files are relative (S12); only out-dir paths embed the generation path.
- SyncTeX records `<gen>/src/./main.tex` (S12), and `<gen>/ext/<i>/…` for folder files. Each artifact key stores its own path map (§1.12).
- A relative path that climbs above the project root resolves inside the generation. TeX either reports the file missing, and Papilot attaches the hint from §1.6, or the read lands outside the universe and fails U.

**Why this closes B1.** TeX can see only the snapshot, so a lookup target created and removed during the build doesn't exist for this build. The result is exactly a clean build of the snapshot. The post-run check then decides whether the snapshot still matches the live tree.

### 1.6 The readable universe (E1)

**Fact.** kpathsea 6.4.2 (TeX Live 2026) ignores `openin_any`.

- `texmf.cnf:698-712` and the kpathsea `NEWS` say `kpse_in_name_ok` now always returns true. The reasons given: in practice no value but `a` worked (luaotfload opens absolute paths), and the restriction could be bypassed anyway.
- With `openin_any=p` and `TEXMFOUTPUT` set, all of these read absolute and `../` paths outside the project (S17): pdfTeX `\input` and `\IfFileExists`, LuaTeX `io.open`, bibtex `\bibliography` and biber `\addbibresource`.

Prevention through kpathsea is therefore impossible on current TeX Live, and earlier versions broke normal LuaLaTeX runs. OS-level confinement is deferred (§8.3).

**Universe.** A build may read:

1. **its generation:** `gen/<id>/src/`, `gen/<id>/ext/` and `gen/<id>/out/`;
2. **the installation:** the trees the probe reports, the font directories and the effective configuration files, all covered by the stamp (§1.8). A recorded font file (`.otf .ttf .ttc .otc .pfb .pfa .afm .tfm .vf`) counts as an installation entry wherever it lives, because system fonts come from configurable places such as fontconfig `<dir>`s. It is still in D, so it is hashed and checked against the ctime rule.

Nothing else may be read. That includes the live project (even by absolute path), a declared folder's live location, and other generations, so a broken FDB rewrite is caught too.

**Check U.** After every run, Papilot resolves every path in the run's read set with `realpath` and classifies it. A path that no longer exists is resolved through its nearest existing ancestor. The read set is the `INPUT` lines of the `.fls`, resolved against its `PWD`, plus every FDB rule source.

- **Any path outside the universe fails the compile** with problem kind `outside-input`. No PDF is published, the generation never seeds, and nothing is reused.
- U depends only on the recorded read set, so the same source fails the same way every time.
- It runs before the post-run check and before publication, for every recipe, exact or opaque.
- A TeX missing-file error for a name that starts with `/` or climbs above the project root gets the same hint.

**What the recorder sees** (S8, S14, S17):

| Read                                                                                                                                                              | Recorded                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| TeX opens: `\input`, `\include`, `\openin` and `\IfFileExists`, images, `\pdffilemoddate`, `\pdfmdfivesum`, `\pdffilesize`, XeTeX `\filemoddate` and `\mdfivesum` | yes, in the `.fls`                                                |
| LuaTeX `io.open`                                                                                                                                                  | yes, via `luatex-core.lua`                                        |
| LuaTeX font files                                                                                                                                                 | yes, via latexmk's log parsing                                    |
| bibtex `.bib`/`.bst`; biber data sources, `.bbx`/`.cbx`/`.dbx`                                                                                                    | yes, via latexmk's `.blg`/`.bcf` parsing                          |
| makeindex with the default style                                                                                                                                  | yes, via the `.idx`/`.ind` rule. `-s style` needs an rc (opaque). |
| XeTeX font files                                                                                                                                                  | no. Inside the project: the font rule (§1.4). Outside: R2.        |
| LuaTeX `lfs.*`, `io.lines`                                                                                                                                        | no: R2                                                            |
| programs started by a latexmkrc                                                                                                                                   | no: opaque recipe, R2                                             |
| a probe for an absolute path that doesn't exist                                                                                                                   | no: R1                                                            |

**Sanitized environment.** Papilot builds the child environment. It removes:

- every kpathsea search-path variable, meaning every variable `kpsewhich --help-formats` lists for a format (`TEXINPUTS`, `BIBINPUTS`, `BSTINPUTS`, `LUAINPUTS`, `OPENTYPEFONTS`, `TEXFONTMAPS`, …);
- `TEXMFDOTDIR`, `TEXMFOUTPUT`, `TEXMF_OUTPUT_DIRECTORY`, `openin_any`, `openout_any` and `shell_escape*`.

Then it sets:

- `TEXINPUTS`, `BIBINPUTS` and `BSTINPUTS` to `.:<gen>/ext/0:…:<gen>/ext/<n-1>:`. That searches the project first, then the folders in declared order, then the installation (the trailing empty element).
- `INDEXSTYLE=<gen>/src/<docdir>:`.

Tree and configuration variables (`TEXMFHOME`, `TEXMFVAR`, `TEXMFCONFIG`, `TEXMFCNF`, `TEXMFLOCAL`, `OSFONTDIR`, `FONTCONFIG_FILE`, `FONTCONFIG_PATH`) pass through and enter the stamp raw, because they define the installation. P21 derives the removal list from `kpsewhich --help-formats`, so a new format variable can't slip through.

Evidence for this environment:

- **S17:** with the search-path variables unset, all of these built normally: pdfLaTeX with bibtex, makeindex, hyperref and a PNG; LuaLaTeX with fontspec; XeLaTeX with fontspec; biber.
- **S20:** a Papilot-set path resolved `\input{shared}`, `\includegraphics{g}`, `\bibliography{ext}` and `\addbibresource{ext.bib}`, and the recorded paths pointed into the folder.

**External folders.** Project settings carry `externalFolders: string[]`: absolute, canonical, existing directories, at most 8, never `/` or the home directory itself.

- **Scope.** Declaring a folder makes its contents readable through compile output, so writing the setting needs the scope that governs filesystem writes. The list is part of the stamp.
- **Outside the project:** a folder is cloned to `gen/<id>/ext/<i>/` and reached through the search paths. Files are referenced by name or by a path inside the folder: `\input{macros}`, `\input{sub/macros}`, `\addbibresource{refs.bib}`, `\includegraphics{logo}`.
- **Inside the project:** an excluded directory (`.git`, `node_modules`) can be declared too. It's then cloned in place in `src/` like any project directory.
- Folder files take part in C3 and D exactly like project files.
- **Absolute paths into a declared folder** are still outside the universe, because they read the live, unfrozen file. The hint says to use the name (§8.4).

**User-facing behaviour.** An undeclared absolute or parent read fails loudly. Example:

> `/Users/me/shared/macros.tex` is outside this project. Papilot compiles a frozen copy of the project and can only read project files and External folders. Add `/Users/me/shared` under External folders and write `\input{macros}`.

Two variants:

- for a path inside the live project: "use a path relative to the project";
- for a path inside a declared folder: "refer to it by name".

The server sends `{ kind: "outside-input", path, suggestedFolder, suggestedName }`, and clients own the translated copy (AGENTS.md, "Languages"). The log keeps the English line.

### 1.7 Seeds (E3)

A **clean generation** can seed the next build. It needs all of:

- exit success with no TeX errors;
- coverage exact (§1.9) and U passed;
- anchor reaped and process group empty (D5, §2.4), which means POSIX only (§2.5);
- the FDB and `.fls` digests recorded in its manifest.

At most one clean generation per document is kept, with `out/` read-only. S6: writes into a read-only seed fail instead of corrupting it.

**Seed set.** Files are chosen by name from the clean generation's `out/`:

- `<job>.aux`, `.toc`, `.lof`, `.lot`, `.loa`, `.lol`, `.thm`, `.out`, `.nav`, `.snm`, `.brf`, `.bbl`, `.bcf`, `.run.xml`, `.idx` and `.ind`;
- each `X.aux` that `<job>.aux` names with `\@input{X.aux}`: the `\include` chapter files, in their subdirectories. The name must be relative and stay inside `out/`;
- `<job>.fdb_latexmk`, rewritten as described below.

**Producers:**

- the engine writes the aux family (`aux toc lof lot loa lol thm out nav snm brf`), `bcf` and `run.xml` (biblatex), and `idx` (`\makeindex`);
- bibtex or biber writes `bbl`;
- makeindex writes `ind`.

**Deliberately left out:**

- logs (`.log`, `.blg`, `.ilg`);
- outputs (`.pdf`, `.xdv`, `.synctex.gz`) and the `.fls`;
- glossaries files, which only an rc recipe produces, and rc recipes never seed;
- every file a document writes under any other name.

**Seeding a new generation:**

1. Verify the clean generation's FDB and `.fls` digests (R8).
2. Clone the seed set into the new `out/`, mirroring the source subdirectories (A1). Rewrite the old generation path to the new one in the FDB (same length). Verify that no occurrence remains and that the FDB strict-parses.
   - Without the rewrite, latexmk ran bibtex and makeindex against the seed's paths (S4).
3. Run `latexmk -g`. Every rule runs, so any PDF present afterwards was written by this run (provenance, R3).

Any failure gives an empty `out/`, a cold build. So does a user "Force rebuild". The seed set is close to what the S5/S10 timings already cloned (those runs had the logs, PDF and `.fls` removed). F7 re-measures it.

**Cold equivalence.** A file outside the seed set can't reach the run, so a removed producer leaves nothing behind (S19):

| v1 → v2                                                | Seeded v2                                   | Cold v2 |
| ------------------------------------------------------ | ------------------------------------------- | ------- |
| v1 writes `oldflag.tex` with `\openout`; v2 drops it   | CLEAN                                       | CLEAN   |
| v1 writes a macro into `main.aux`; v2 drops the writer | CLEAN, after one extra pass                 | CLEAN   |
| v1 writes `flag.aux` with `\openout`; v2 drops it      | CLEAN (an extension-only list gave **OLD**) | CLEAN   |
| a document whose aux has two fixed points              | OLD                                         | CLEAN   |
| `\includeonly{ch1}` added; a reference into `ch2`      | resolved from the saved `ch2.aux`           | `??`    |

Every run that reads a seeded file also rewrites it, except in the last two rows:

- **Aux fixed-point residual.** latexmk reruns until the aux files stop changing, so the result is a fixed point reached from the seed.
  - A document with one fixed point converges to the cold result (row 2).
  - A document whose output depends on aux content that the same output writes back has two fixed points, and can stay at the seed's one (row 4).
  - This is rare in practice, and Force rebuild reaches the cold result. Pinned by F21d.
- **`\includeonly`.** LaTeX deliberately reads the saved `.aux` files of excluded chapters so their references resolve, which a cold build can't do. Papilot keeps that behaviour (§8.5). Pinned by F21e.

Revision 3's hygiene rule (D2) is deleted: the list makes it unnecessary.

### 1.8 Compile stamp and installation identity

The stamp is sha256 over a canonical JSON of the fields below. A mismatch means no hit and an empty generation.

| Field                                                                                                                                                                                                                                                                                      | Source                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Papilot versions (layout, argv template, seed list); engine; compiler; `haltOnError`; `allowShellEscape`; document path; host `workspaceRoot`; canonical project root; external folders                                                                                                    | config and host                                                                   |
| latexmkrc path and sha256                                                                                                                                                                                                                                                                  | project. Any rc also makes the recipe opaque (§1.9).                              |
| helper identities: `latexmk`, `perl`, the engine, `bibtex`, `biber`, `makeindex`, `xdvipdfmx`, and `kpsewhich` (the resolver)                                                                                                                                                              | PATH lookup in Node, no subprocess: `realpath, size, mtimeNs, ctimeNs`, or absent |
| probe output: tree variables and format search paths                                                                                                                                                                                                                                       | probe (below)                                                                     |
| each candidate `texmf.cnf`: sha256 or `missing`                                                                                                                                                                                                                                            | the directories of the cnf path                                                   |
| each `ls-R` of a `!!` tree: sha256 or `missing`                                                                                                                                                                                                                                            | probe trees                                                                       |
| `tlpkg/texlive.tlpdb`: sha256 or `missing`. Distribution packages have none; their triggers rewrite `ls-R`.                                                                                                                                                                                | located from the engine path                                                      |
| effective maps and driver config: `pdftex.map`; `kanjix.map` and `cid-x.map` (`-progname=dvipdfmx`); `dvipdfmx.cfg` (`-progname=dvipdfmx -format='other text files'`). Each sha256 or `missing`.                                                                                           | probe. `updmap-sys` rewrites these in place without touching `ls-R`.              |
| fingerprints of `TEXMFHOME`, `TEXMFVAR` without `luatex-cache/`, and `TEXMFCONFIG`: sha256 of the sorted `(path, kind, size, mtimeNs, ctimeNs)` of every entry, directories included, or `missing`                                                                                         | walk                                                                              |
| XeTeX/LuaTeX: fingerprints of the `OSFONTDIR` entries and the platform font directories. macOS: `/System/Library/Fonts`, `/Library/Fonts`, `~/Library/Fonts`. Linux: `/usr/share/fonts`, `/usr/local/share/fonts`, `~/.local/share/fonts`, `~/.fonts`.                                     | walk                                                                              |
| XeTeX/LuaTeX: fontconfig candidates `$FONTCONFIG_FILE`, `$FONTCONFIG_PATH/fonts.conf`, `/etc/fonts/fonts.conf`, `$XDG_CONFIG_HOME/fontconfig/fonts.conf`, `~/.fonts.conf` and `$TEXMFSYSVAR/fonts/conf/fonts.conf`, plus every file in a `conf.d/` next to each. Each sha256 or `missing`. | fixed list                                                                        |
| biber configuration candidates, in biber's search order: `$XDG_CONFIG_HOME/biber/biber.conf`, `~/.biber.conf`, `~/Library/biber/biber.conf` on macOS, `%APPDATA%\biber.conf` on Windows. Each sha256 or `missing`.                                                                         | fixed list                                                                        |
| the tree and configuration variables that pass through (§1.6)                                                                                                                                                                                                                              | process env                                                                       |

Hashes are recomputed through the stat cache on every check. Not in the stamp: the date, the `PATH` string, project files.

**Why TEXMFHOME is fingerprinted rather than declared.** E1 asked for a choice.

- kpathsea searches `TEXMFHOME`, `TEXMFVAR` and `TEXMFCONFIG` on disk without an `ls-R`, so any added file can change a lookup.
- A fingerprint over the names, sizes, mtimes and ctimes of every entry catches adds, removes and edits. It covers directories too, so an add followed by a remove still leaves a ctime trace.
- Declaring would freeze `TEXMFHOME`, but it means pointing `TEXMFHOME` at a fresh clone for every build. It also can't work for `TEXMFVAR`, which luaotfload and `fmtutil` write during builds. One rule for all three trees is simpler.
- `luatex-cache/` is left out. kpathsea never searches it, and luaotfload's reads of it are recorded, so they're in D under the ctime rule.
- Measured here (S21): `TEXMFHOME` and `TEXMFCONFIG` missing; `TEXMFVAR` 19 entries in 0.4 ms; system font directories 390 entries in 1.4 ms.
- A tree with more than 20,000 entries makes the recipe opaque and comes with a diagnostic.

**Probe.** Separate `kpsewhich -engine=<e> -progname=<fmt>` commands, one per question, so no output ever needs splitting:

- `-var-value=V` for `TEXMFHOME`, `TEXMFVAR`, `TEXMFCONFIG`, `TEXMFLOCAL`, `TEXMFDIST`, `TEXMFMAIN`, `TEXMFSYSVAR`, `TEXMFSYSCONFIG`, `TEXMFCNF` and `OSFONTDIR`;
- `-show-path=F` for `tex`, `bib`, `bst`, `ist`, `lua`, `tfm`, `vf`, `map`, `enc files`, `type1 fonts`, `opentype fonts`, `truetype fonts` and `cnf`;
- one lookup for each of the four effective files above.

How it runs:

- **Execution.** The commands run with the build's sanitized environment, in parallel, with a hard timeout. 26 commands took 420–460 ms wall time on this loaded machine; a single call takes about 70 ms (S15, S21).
- **Candidate cnf files** are `<dir>/texmf.cnf` for each of the 22 directories in the cnf path, whether present or not (S20).
- **Validation.** Every variable must expand. Every tree must be a directory or missing; a regular file is rejected. Every effective file must be a regular file or missing.
- **Memo key:** the resolver and engine identities, the sanitized environment, and the full stat (or absence) of every candidate cnf, every `ls-R`, the TeX Live database and the effective files. Any change re-probes.
- **Failures:** a failed, timed-out or partial probe is never memoized. It means no hit and an empty generation.
- The memo saves subprocesses only. The stamp's content hashes are recomputed every time.

A project-local `ls-R` or `texmf.cnf` makes the recipe opaque.

### 1.9 Coverage and opaque recipes (E4)

**Exact recipes:** pdfLaTeX, LuaLaTeX or XeLaTeX, with bibtex, bibtex8 or bibtexu, biber with local data, and makeindex with the default style. There is no rc and no shell escape. The read coverage is the table in §1.6.

**Opaque recipes** always build cold. They're never reused and never seed.

| Trigger                                                                                                                   | Known                     |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| any project latexmkrc, configured or detected and enabled: custom deps, hooks, other programs, `-s style.ist`, glossaries | before the run (stamp)    |
| shell escape enabled                                                                                                      | before the run            |
| `ls-R` or `texmf.cnf` inside the project                                                                                  | before the run (snapshot) |
| a TEXMF tree with more than 20,000 entries                                                                                | before the run (stamp)    |
| biber with an `http(s)://` data source                                                                                    | after the run (`.bcf`)    |

**Current check for opaque recipes.** latexmk's FDB doesn't cover what an rc runs. So the post-run check replaces C2 over D with C2 over the **whole frozen snapshot**:

- every file in `src/` and in every `ext/<i>/` is compared with the live project and folders on `(name, sha256, mtimeS)`;
- C3, C1 and the installation entries of D are checked as usual.

Cost: hashing the frozen project once per opaque build, 23–49 ms for 53 MB and roughly 0.5–1 s at the 1 GiB bound, on top of a cold build. Programs an rc starts could still read outside the project. That's user code with the same trust as shell escape (R2).

**Opacity discovered after a seeded run** (a remote biber source in the `.bcf`): Papilot discards the result and reruns cold from the same snapshot.

A cold build costs 6.5–6.9 s on the thesis and about 1 s on small papers.

### 1.10 Compile flow

One actor job per `(project, document)`:

1. **Hit check.**
   1. Compute the stamp: memoized probe, about 20 stats, fingerprints (≈ 2 ms).
   2. Walk the project and folders for C3, and stat D through the cache.
   3. If the latest clean result has exact coverage and C holds, reply with its artifact. No snapshot and no TeX: ≈ 7–9 ms on the thesis.
2. **Snapshot** into `gen/<new>/` and run the frozen walk (§1.5).
3. **`TestGate.afterSnapshot(genId)`**: a no-op in production (§6).
4. **Seed** `out/` from the clean generation if the stamp matches, coverage is exact and the host is POSIX; otherwise start empty. Mirror the source subdirectories into `out/` (A1).
5. **Run** `latexmk -g` under the anchor (§2).
6. **`TestGate.afterRunExit(genId)`.**
7. **Classify the exit:** clean; with errors (`-f` and a PDF exists); or failed (no PDF).
8. **Parse** the FDB and `.fls` strictly into the read set. A parse failure is an internal error: nothing is presented or reused.
9. **U** (§1.6). A failure produces `outside-input` and stops here.
10. **Opacity found after a seeded run:** go back to step 4 with an empty `out/` and the **same** snapshot.
11. **Manifest:** D, with snapshot entries hashed from the frozen copy and installation entries hashed live.
12. **Post-run check** (§1.11).
13. **Publish** (§1.12). Mark the generation able to seed if it qualifies. Retire superseded generations once their supervisors are released.

### 1.11 Post-run check, retries and keys

Right after a build, Papilot evaluates C against **that build's own manifest** on the live tree:

- C1, recomputed;
- C2: over D for exact recipes, over the whole snapshot for opaque ones;
- C3.

**Installation entries** must also have `ctime < t_snapshot − 2 s`. They're read live, and this proves they didn't change during the build. The first build that writes a luaotfload cache entry or an on-the-fly format fails this rule once and recompiles.

- **The check passes:** publish `current: true`.
- **The check fails:** recompile immediately with a new snapshot, up to 3 builds per request. After that, publish the last one with `current: false` and `staleReason: "inputs-changed"`.

The build row keeps **`current_key`**, the newest result published `current: true`, and **`latest_key`**, the newest published result, with `latest_current` and `stale_reason`.

| Surface                                            | Behaviour                                                                                                 |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| compile reply                                      | the latest result with `current`                                                                          |
| `manuscript.get` / `subscribe` snapshot and events | both keys and `current`                                                                                   |
| HTTP `…/latest` artifact route                     | serves `latest_key` with a `Papilot-Build-Current: true\|false` header; `?current=1` serves `current_key` |

No client renders manuscripts yet: `papilot/web` and `papilot/mobile` only register branding, flags and translations. Phase 1 makes `current: false` impossible to miss at the API: the field is required in `@papilot/contracts` and repeated as a response header. The first viewer must render a "may be out of date" banner, which is an acceptance criterion in `phase1-backend-api.md` (P16).

### 1.12 Publication and artifacts

1. **Stage:** clone-copy the PDF and SyncTeX into `artifacts/.staging-<uuid>/`, fsync, then **hash the staged files**: `K = sha256(pdf ‖ 0x00 ‖ synctex.gz)`. The served bytes always hash to K (R5). K isn't stable across generations, because pdfTeX's `/ID` and SyncTeX's paths include the generation path.
2. **Install:** rename the staging directory to `artifacts/<K>/`. If that already exists, adopt it.
3. **Write** `logs/<runId>.log`.
4. **Commit under the host lease** (§3.2). The commit requires that the job is still the document's current job, and that the project is live with the run's root. One Papilot transaction then:
   - inserts the `manuscript_artifacts` row for K if it's absent;
   - updates the build row: keys, `current`, status, problems, stamp, root, log path and, for clean generations, the manifest.
5. **Crash between install and commit:** the unreferenced artifact is adopted by a later identical build or removed by startup GC.

**Per-key metadata.** The table is `manuscript_artifacts (project_id, document, key, path_map, pages, created_at)`.

- `path_map` maps prefixes back to live locations: `{ "<gen>/src/": projectRoot, "<gen>/ext/<i>/": folder_i }`.
- SyncTeX lookups, page sizes and the outline for K always use K's row. So an older key A still maps correctly after B and C are published, and after A's generation is retired.

**Pinning** uses an in-memory registry per document:

- `resolveAndPin(K)` checks that K is live and increments its refcount in **one synchronous step**, with no `await` in between.
- `retire(K)` marks K retired in one synchronous step. After that, `resolveAndPin(K)` refuses.
- A retired key's files are deleted when its refcount reaches 0.
- Every HTTP stream and SyncTeX query pins for its lifetime. It releases in a finalizer that runs on completion, on error and on client abort.
- Deleting a retired key's row is a Papilot write under the lease.

**Expired keys.** When `resolveAndPin` refuses, the request gets `410 Gone` with `{ latestKey, currentKey, current }`. A reader that holds a pin when its key is retired finishes normally; the next request gets 410.

**Retention per document:** one clean generation plus the in-flight ones; the artifacts for `current_key` and `latest_key` plus one more; the last 5 logs.

### 1.13 Cost on a thesis-sized project

The fixture (`gen.py`) has:

- 201 `.tex` files (20 `\include`d chapters × 9 `\input`s);
- 50 PNGs of about 1 MB;
- a 300-entry `.bib` with natbib, makeindex and hyperref.

That's 274 entries and 51 MB.

| Operation                                                              | Time                                                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| hit check, nothing changed: walk + D stat + stamp stats + fingerprints | **≈ 7–9 ms** (walk 4.2 ms, D stat ≈ 1 ms, fingerprints ≈ 2 ms; S9, S21)              |
| hit check after a probe memo miss                                      | + 420–460 ms (26 parallel commands, S21)                                             |
| snapshot: per-file clone, then frozen walk                             | 63–174 ms + ≈ 4 ms (S11, S9)                                                         |
| snapshot of 8,902 entries: per-file clone / native directory clone     | 1.0–2.1 s / 58–71 ms (S11)                                                           |
| manifest: sha256 of D from the frozen copy (53 MB, every build)        | 23–49 ms (S9)                                                                        |
| seeded `-g` section edit                                               | 1.66–1.75 s (S5, S10). The review measured 1.10 s forced against 0.96 s incremental. |
| seeded `-g` `.bib` edit / forced with no change                        | 2.17 s / 1.64 s (S3, S5)                                                             |
| cold build: first build, opaque recipes, Windows                       | 6.5–6.9 s (S1)                                                                       |
| staging hash, 49 MB                                                    | ≈ 37 ms                                                                              |
| current branch, any change                                             | cold, 6.5–6.9 s                                                                      |

### 1.14 Invalidation rules

| Event                                                                                                                                      | Detected by    | Action                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | ---------------------------------------------------------- |
| content or mtime (≥ 1 s) change to a file in D: project, folder or installation                                                            | C2             | seeded `-g`                                                |
| file in D deleted                                                                                                                          | C2             | seeded `-g`; the old PDF is never republished (provenance) |
| any add, remove or rename in the project or a folder: link targets, `\IfFileExists` targets, `\graphicspath` order, local `.sty` shadowing | C3             | seeded `-g`                                                |
| a change to `TEXMFHOME`/`TEXMFVAR`/`TEXMFCONFIG`, fonts, maps, cnf, `ls-R`, the TeX Live database, helpers, env, settings, root or folders | C1             | empty generation                                           |
| change after the snapshot, during the build                                                                                                | post-run check | immediate recompile; `current: false` after 3 builds       |
| a read outside the universe                                                                                                                | U              | compile fails with `outside-input`                         |
| errors, failure, kill, non-empty group                                                                                                     | not clean      | the next build seeds from the last clean generation        |
| seed digest mismatch or missing `.fls`                                                                                                     | seeding        | empty generation                                           |
| opaque coverage; opacity found after a seeded run                                                                                          | §1.9           | empty generation; cold rerun from the same snapshot        |
| user "Force rebuild"                                                                                                                       | request flag   | empty generation                                           |

### 1.15 Persisted state and migration

- **`manuscript_builds`** (PK `project_id, document`):
  - drop `tree_hash` and `config_hash`;
  - rename `deps_json` to `manifest_json`;
  - add `stamp`, `workspace_root`, `clean_gen`, `current_key`, `latest_key`, `latest_current`, `stale_reason` and `log_path`.
- **`manuscript_artifacts`** (new, PK `project_id, document, key`): `path_map_json`, `pages_json`, `created_at`.
- **`paper_projects`:** add `root`, the root the stored configuration was inspected from, and `external_folders_json`.
- **Migration `004`**, forward-only: apply the schema changes, clear the build rows, and stage legacy build directories to trash. None of 001–003 has shipped.
- **Startup GC:** empties `trash/`; removes unreferenced generations, artifacts and logs; removes the directories of projects the host doesn't list.

### 1.16 Behaviour on uncertainty

| Uncertainty                                    | Behaviour                                                             |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| stamp, manifest or digests unreadable          | no hit; empty generation                                              |
| probe fails, times out or is partial           | no hit; empty generation; never memoized                              |
| recorder output doesn't parse after a build    | the compile fails with an internal error; nothing presented or reused |
| a read outside the universe                    | the compile fails with `outside-input`                                |
| snapshot over a bound, `ENOSPC`, `EIO`, cancel | the compile fails or is cancelled; the generation is trashed          |
| live tree keeps changing                       | 3 builds, then `current: false`                                       |
| group not empty at acceptance                  | published, but never a seed                                           |
| staging, hash or install fails                 | the compile fails; the row is unchanged                               |

### 1.17 Residual risks

Each residual is pinned by a test. Force rebuild remains available for all of them.

| #   | Residual                                                                                                                    | Why it remains                                                                                       | Pinned by                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| R1  | A probe for an absolute or parent path outside the universe that doesn't exist (`\IfFileExists{/abs/x}` is false)           | Not recorded. Creating the file doesn't invalidate the result; the next build that reads it fails U. | F27e                                                           |
| R2  | Unrecorded reads: XeTeX font files outside the project (`Path=/abs/`), LuaTeX `lfs.*` and `io.lines`, programs an rc starts | No recorder. Closing it needs OS confinement (§8.3).                                                 | F27f: asserts the current behaviour, so a change surfaces here |
| R3  | A document whose aux has two fixed points                                                                                   | §1.7                                                                                                 | F21d                                                           |
| R4  | `\includeonly` carries the saved aux of excluded chapters                                                                   | LaTeX's own semantics (§1.7, §8.5)                                                                   | F21e                                                           |
| R5  | Filesystems without kernel ctime (FAT, exFAT, some network mounts); clock skew for installation files on network mounts     | The stat-cache racy rule and the installation ctime rule assume kernel ctime                         | P8 (racy and skew cases)                                       |
| R6  | Fonts that the platform font service finds outside the listed directories, such as macOS downloadable fonts                 | Not fingerprinted                                                                                    | documented; no CI fixture is possible                          |
| R7  | Lookups of scratch names, which are left out of the tree shape                                                              | The exclusion list                                                                                   | P8                                                             |
| R8  | Deliberate `setsid` escapees (D5)                                                                                           | Out of scope, and harmless to results                                                                | R5 (process test)                                              |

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

**Release** means closing the anchor's stdin: the watcher SIGKILLs the whole group. Parent death closes the pipe the same way.

Revision-1 measurements:

- with a TERM-ignoring straggler, the group was gone 13 ms after the status;
- 302 ms after a 300 ms release;
- 711 ms after a 700 ms release of real latexmk + pdflatex;
- gone after the Node parent was SIGKILLed.

### 2.2 Signal rules (POSIX)

- **S1.** Papilot signals only `-anchor.pid`, and only while that child is unreaped. An unreaped leader holds its PID and group, so the group can't have been reused.
- **S2.** Signals are sent only from timer callbacks, re-checking S1 first.
- **S3.** No positive-PID signals. No probe ever decides whether to _signal_. The single signal-0 probe in §2.4 gates acceptance only, and errs towards "not accepted".
- **S4.** The watcher kills its own group.
- **S5.** Papilot never signals a group after observing its anchor's exit.
- **S6.** Assumption: libuv is the only reaper of Papilot's children. There's no `waitpid(-1)` or SIGCHLD reaper in-process, and a structural test covers Papilot code.

### 2.3 Release and settlement

- **Release** happens as soon as any of these does: the status line arrives; the run is aborted, times out or is deleted; the server shuts down; or the anchor exits for any reason. After an external kill, the still-living watcher kills the rest (R6).
- **`startLatexmk`** returns `{ result, abort(), outcome }`. `result` rejects **immediately** on abort or timeout, and nothing waits on `close`.
- **Isolation:** each run writes only into its own generation, and published bytes are staged copies. So nothing waits on `outcome`: cancel and supersede reply at once, and the next build starts at once. A cancelled generation is trashed (§1.5).

### 2.4 Acceptance and the threat model (D5)

**Threat model.**

- The user isn't adversarial, and shell escape is off.
- TeX, latexmk and the helpers don't daemonize, and latexmk waits for its children.
- Deliberate `setsid`/`setpgrp` escapees are **out of scope**. That's documented, and they're harmless to results because generations are unique and published bytes are staged.

**Acceptance** (eligibility to seed) requires both:

- the anchor was reaped;
- `kill(-pgid, 0)` returns `ESRCH`.

Papilot polls the probe on timers for up to 500 ms, because orphaned zombies are reaped by init/launchd.

- If the probe still doesn't return ESRCH, the generation is **not** accepted: it publishes normally but never seeds.
- A reused PGID can only make the probe report "not empty", which is the safe direction.
- The probe never leads to a signal (S3).

**Outcome report:** `{ status, anchor: exited|signalled|unreaped-at-deadline, fallbackKill, groupEmpty }`. The fallback SIGKILL to `-pgid` is sent once, 1 s after release, and only while the anchor is unreaped (S1/S2). It's for diagnostics only.

### 2.5 POSIX and Windows specifics

**POSIX.** The script uses POSIX `sh` features only: bash in POSIX mode on macOS, dash on Debian/Ubuntu. CI runs the real-process tests on both.

**Windows:**

- latexmk is the leader, spawned with `windowsHide`.
- On abort or timeout, `taskkill /PID <pid> /T /F` runs asynchronously with a 2 s timeout, and only while the leader's handle is held.
- Papilot never runs taskkill after the leader has exited.
- **Never seeds.** A group probe isn't possible, so no generation can prove its writers are gone. Every Windows compile starts from an empty `out/` until a Job Object gives a tree-wide guarantee (§8.7).
- Hits are still allowed: they read only the manifest and staged artifacts.
- `groupEmpty` is reported as unknown.

---

## 3. Project lifecycle (D6)

### 3.1 Facts

- **Separate databases.** Papilot's SQLite file is its own: `PapilotSqlite` is an isolated layer over its own `dbPath` (`papilot/server/src/persistence/PapilotSqlite.ts`), separate from T3's database. **No transaction can span both.**
- **T3's per-project lock.** T3 commits every project command under a per-project lock (`projectLocks.withLock`, `apps/server/src/project/ProjectService.ts:485`). That includes delete and `meta.update`, which can change `workspaceRoot` (`ProjectCommands.ts:213`).
- **The delete hook runs after the lock is released,** once `commit` returns (`ProjectService.ts:911-916`).
- **Project IDs are never reused.** `project.create` rejects an existing row, deleted rows included (`ProjectCommands.ts:166-170`, `ProjectService.ts:425`).

### 3.2 The equivalent serialization point: a host lease

There's one new host API. It's a small patch to `packages/shared/src/serverExtensions.ts` and to the adapter in `apps/server/src/server.ts:943`, recorded in `papilot/UPSTREAM_PATCHES.md`:

```ts
withLiveProject<A, E>(projectId, f: (p: ServerExtensionProject) => Effect<A, E>):
  Effect<Option<A>, E>   // runs f under T3's project lock iff the project row is live; None otherwise
```

How Papilot uses it:

- **Every Papilot write runs `f` = one short Papilot SQLite transaction**, holding the lease. That covers ensure-insert, configure, build commit, artifact rows, and annotation create, update, clear and delete. A structural test checks that writers are reachable only through the lease. No builds, walks or I/O beyond that transaction run under it.
- **Delete.** T3's delete waits for the lease, or the lease sees the project as deleted. A Papilot write therefore commits either before the deletion commits, in which case the hook removes its rows, or not at all. That includes a writer paused just before the hook.
- **Root changes.** The same holds for `meta.update`, so a build commit compares the run's root with the live root under the lock. A result from an old root never becomes current. Reads also compare a row's recorded root with the host's root, and report `current: false` on mismatch for a root that changes after the commit.
- **Deadlock-free.** T3 calls the delete hook outside the lock, and Papilot's hook doesn't take the lease.
- **Crash between T3's commit and the hook:** startup reconciliation deletes the rows of projects the host doesn't list. A failed inventory deletes nothing.

### 3.3 Ensure, delete, annotations

**Ensure.** Inspection walks the project and reads its configuration **outside** the lease, and returns the root it inspected. Then, under the lease, Papilot reads the live root from the host:

- **no row:** insert the configuration together with `paper_projects.root` = the inspected root, but only if the live root equals it;
- **existing row** whose stored `root` equals the live root: return it;
- **existing row** with a different `root`: release, re-inspect outside the lease, recheck under the lease, then update the configuration and `root` together.

A mismatch at insertion also re-inspects once. A second mismatch on any path returns a retryable error.

**Delete hook** (an actor step):

1. invalidate the job token;
2. release the supervisors;
3. delete the rows;
4. rename `builds/<projectId>` to trash;
5. reply;
6. remove the trash asynchronously and surface errors.

**Annotations.** `AnnotationService.create:294` and the other annotation writes move their liveness check into the lease.

**Deleted:**

- `projectLifecycleGen` (`ManuscriptService.ts:837-845`, `:958`, `:1233-1249`, `:2574`);
- the ensure retry and identity comparisons (`:1226-1282`);
- the post-delete trash scan;
- revision 2's tombstone table.

---

## 4. Invariants

| #   | Invariant                                                                                                                                                   | Enforcement                                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| I1  | A build reads only its generation and the installation. Any other recorded read fails the compile.                                                          | **By construction:** a `Manifest` can only be built from a read set that passed U. **Fixtures** F27, F20. |
| I2  | A reply is `current: true` only if C held against an accepted manifest (a hit), or the post-run check passed for the build that produced it.                | **By construction:** a single `CurrentResult` constructor. **Tests** P8, P10.                             |
| I3  | Every decision is monotone: anything unverifiable means no hit or a failed compile.                                                                         | **Property test** P8                                                                                      |
| I4  | Only clean generations seed, only after digest verification, only the listed names, and only on POSIX.                                                      | **By construction:** branded `CleanGeneration`; `seedFiles()` allowlist. **Tests** P13, P14, F21.         |
| I5  | Generation paths are unique and never reused; clean `out/` dirs are read-only; a seeded clone holds no reference to its seed; a snapshot holds no symlinks. | **Structural test**; F8, F18                                                                              |
| I6  | A published PDF was written by the run that publishes it.                                                                                                   | **By construction:** outputs aren't seeded, and `-g` runs every rule. **Fixture** F1.                     |
| I7  | Served bytes hash to their key. A pinned key is never deleted. Resolve-and-pin is atomic with respect to retirement.                                        | **Tests** P11, P20, F26                                                                                   |
| I8  | Every Papilot write runs under the host lease.                                                                                                              | **Structural test**; P12                                                                                  |
| I9  | POSIX signals follow S1–S5, and probes never lead to signals.                                                                                               | **Property tests** P1, P2, P6                                                                             |
| I10 | The caller settles immediately, and nothing waits on cleanup.                                                                                               | **Deterministic tests** P3, P5                                                                            |
| I11 | Papilot releases the anchor on every exit. Acceptance requires a reaped anchor and ESRCH.                                                                   | **Tests** P4, P15, R6                                                                                     |
| I12 | Server death releases every group.                                                                                                                          | **Real-process test** R3                                                                                  |
| I13 | Every request gets exactly one terminal reply, and terminal events equal the snapshot.                                                                      | existing model test                                                                                       |
| I14 | No sync filesystem calls in compile, publish or prune.                                                                                                      | **Structural test**                                                                                       |
| I15 | Every stamp field changes the stamp. Every memo-key field invalidates the probe memo. A failed probe is never memoized.                                     | **Tests** P9, P17                                                                                         |
| I16 | Opaque coverage is never reused or used as a seed, and its post-run check covers the whole snapshot.                                                        | **Fixtures** F3b, F4, F5, F16, F24, F29                                                                   |
| I17 | `current: false` is never silent at the API.                                                                                                                | **Test** P16                                                                                              |
| I18 | Shapes and snapshot hashes come from the frozen tree. Live stats are only a hash cache.                                                                     | **By construction:** the manifest is built from a `FrozenTree`. **Fixture** F20.                          |
| I19 | The child environment holds no search-path variable that Papilot didn't set.                                                                                | **Tests** P21, F28                                                                                        |
| I20 | Snapshots are bounded, and every failed or cancelled generation is unreferenced and trashed.                                                                | **Test** P18                                                                                              |
| I21 | Every clone path preserves mtime at whole seconds.                                                                                                          | **Test** P19                                                                                              |

---

## 5. Map of every finding

**Legend:**

- **E:** eliminated by the named design element; the regression test is named.
- **M:** moot because the mechanism is gone.
- **K:** kept as an existing fix in non-contested code (§9).

### 5.1 Review history (messages 3–15, latest review)

| Msg    | #              | Finding                                                                                                                                                                                                | Disposition                                                                                   |
| ------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| 3      | 1              | latexmkrc trust                                                                                                                                                                                        | K. Any rc also makes the recipe opaque (§1.9).                                                |
| 3      | 2–5, 8, 10–17  | SyncTeX symlink; line bounds; option injection; outline scope; supersede race; WASM in SEA; snapshot/subscribe; deletion cleanup; clears; group patch; progress/cancel; doubled prefix; memory bounds  | K. Annotations scope: §9.                                                                     |
| 3      | 6              | interrupt releases the semaphore while the process runs                                                                                                                                                | E: unique generations, immediate settle. P5, R2.                                              |
| 3      | 7              | Windows kills only the leader                                                                                                                                                                          | E: `taskkill /T` while the handle is held. P7.                                                |
| 3      | 9              | stale PDF after `.bib`/figure/class/config edits                                                                                                                                                       | E: C. F2, F8, F13.                                                                            |
| 3      | 18             | retention                                                                                                                                                                                              | E: §1.12                                                                                      |
| 4      | —              | license notice                                                                                                                                                                                         | K                                                                                             |
| 5      | A, B, D–G, I–L | startup data loss; lost annotation edits; unbounded numbers; supersede window; stuck building; progress buffer; swallowed delete errors; license shipping; detected rc re-enabled; cancel-idle success | K                                                                                             |
| 5      | C              | dependencies hashed after TeX (mid-build edit)                                                                                                                                                         | E: frozen snapshot, hashes from the frozen copy, post-run check. F9, F20.                     |
| 5      | H              | pruning on cancel                                                                                                                                                                                      | E: cancelled generations trashed; GC. P18.                                                    |
| 6      | 1              | deleted dependency gives a stale PDF                                                                                                                                                                   | E: C2 plus provenance. F1.                                                                    |
| 6      | 2–7            | stuck building; concurrent config; `latest` serves the wrong doc; rejection fixtures; memory test; delete hook                                                                                         | K. `latest` semantics: §1.11.                                                                 |
| 7      | 1              | symlink target / `..fig.png`                                                                                                                                                                           | E: links resolved into the snapshot. F8.                                                      |
| 7      | 2              | terminal-event races                                                                                                                                                                                   | K                                                                                             |
| 8      | 1, 3           | dead actor; acknowledged cancel commits ready                                                                                                                                                          | K. Job token checked at commit.                                                               |
| 8      | 2              | live symlink retarget                                                                                                                                                                                  | E: links resolved; the shape follows links; the content is in D. F8.                          |
| 8      | 4              | root change                                                                                                                                                                                            | E: root in the stamp; lease commit check; read-side root check. F8, P12.                      |
| 8      | 5              | case-insensitive path                                                                                                                                                                                  | M: no containment logic; U classifies by `realpath`. F8 on a case-insensitive volume.         |
| 8      | 6              | escalation stops on parent close                                                                                                                                                                       | E: anchor. R1, R3.                                                                            |
| 8      | —              | mailbox-only mutations; progress fiber; bounded bus; model determinism                                                                                                                                 | K                                                                                             |
| 9      | 1, 4, 5        | shutdown strands replies; terminal overflow; model determinism                                                                                                                                         | K                                                                                             |
| 9      | 2              | first-time detection outside the mailbox                                                                                                                                                               | E: ensure under the lease. P12.                                                               |
| 9      | 3              | directory-symlink retarget; recorder dedupe                                                                                                                                                            | E: links resolved. F8.                                                                        |
| 9      | —              | Windows settles before taskkill; POSIX PGID reuse                                                                                                                                                      | E: P7; S1/S2 with P2                                                                          |
| 10     | 1              | `symlink/..`; external link                                                                                                                                                                            | E: links resolved; outside reads fail U. F8, F27.                                             |
| 10     | 2              | old manifest versions                                                                                                                                                                                  | E: strict, versioned manifest. P8.                                                            |
| 10     | 3, 4           | POSIX identity probing; Windows deadline                                                                                                                                                               | E: S1–S5; P1, P2, P7                                                                          |
| 10     | 5              | delayed ensure recreates deleted state                                                                                                                                                                 | E: lease. P12.                                                                                |
| 10     | 6              | sync FS                                                                                                                                                                                                | E: I14                                                                                        |
| 10     | 7              | model payload                                                                                                                                                                                          | K                                                                                             |
| 11     | 1, 2           | absolute external input; symlinked root                                                                                                                                                                | E: U rejects absolute inputs; declared folders by name; canonical root in the stamp. F27, F8. |
| 11     | 3              | old deletion removes the replacement's PDF                                                                                                                                                             | M: IDs never reused, unique generations                                                       |
| 11     | 4              | Windows kill can't settle                                                                                                                                                                              | E: I10, P7                                                                                    |
| 11     | 5              | missing recorder data stays cacheable                                                                                                                                                                  | E: a parse failure fails the compile; never reused. F17, P8.                                  |
| 11     | 6              | descendant outlives the leader                                                                                                                                                                         | E: release plus the acceptance probe. R1, P15.                                                |
| 11     | 7              | hits hash large assets on the loop                                                                                                                                                                     | E: async hashing through the stat cache. P8.                                                  |
| 11     | 8              | model transition                                                                                                                                                                                       | K                                                                                             |
| 11     | 9              | drive-relative path                                                                                                                                                                                    | E: `realpath` classification; an unresolvable path fails U. P8.                               |
| 11     | —              | strict manifest; prune batching; net reduction                                                                                                                                                         | E: P8; K; §7                                                                                  |
| 12     | 1              | fractional-time FDB parse drops `.bib`                                                                                                                                                                 | E: strict parser with fixtures. P8.                                                           |
| 12     | 2              | distribution exemption drops editable symlinks                                                                                                                                                         | M: no exemptions                                                                              |
| 12     | 3              | timeout hangs on pipes                                                                                                                                                                                 | E: R1                                                                                         |
| 12     | 4              | in-flight ensure returns the old config                                                                                                                                                                | E: lease plus the persisted root. P12.                                                        |
| 12     | 5              | kpsewhich timeout, memoization, identity                                                                                                                                                               | E: separate commands, memo key, no cached failures (§1.8). P17.                               |
| 12     | 6              | wall-clock escalation                                                                                                                                                                                  | M                                                                                             |
| 12     | —              | mutations: PWD; sync trash; TEXMFHOME exemption                                                                                                                                                        | M; K; M (fingerprinted, §1.8)                                                                 |
| 12     | —              | ctime spurious rebuilds                                                                                                                                                                                | E: ctime only invalidates the stat cache                                                      |
| 13     | 1              | weak recorder validation                                                                                                                                                                               | E: strict parse; recorder digests. F17, P8.                                                   |
| 13     | 2              | ensure identity                                                                                                                                                                                        | E: lease plus the persisted root. P12.                                                        |
| 13     | 3, 5           | kpsewhich partial caching and its mutations                                                                                                                                                            | E: failed or partial probes are never memoized. P17.                                          |
| 13     | 4              | UNC paths                                                                                                                                                                                              | E: parser fixtures. P8.                                                                       |
| 13     | —              | contracts test script                                                                                                                                                                                  | K                                                                                             |
| 14     | 1              | truncated FDB accepted                                                                                                                                                                                 | E: strict parser with truncation fixtures. P8.                                                |
| 14     | 2              | concurrent ensures return null                                                                                                                                                                         | M: no counter                                                                                 |
| 14     | 3              | contracts suite                                                                                                                                                                                        | K                                                                                             |
| 14     | —              | mutations: header-less FDB; delete-generation bump                                                                                                                                                     | E (fixture); M                                                                                |
| 15     | 1              | truncated before the producer rule                                                                                                                                                                     | E: fixture. P8.                                                                               |
| 15     | 2              | pipe-holding descendant                                                                                                                                                                                | E: R1                                                                                         |
| 15     | 3              | partial distribution-root memo                                                                                                                                                                         | E: P17                                                                                        |
| 15     | —              | between-rules mutation                                                                                                                                                                                 | E: fixture                                                                                    |
| latest | 1              | HIGH: signals a reused process group                                                                                                                                                                   | E: S1/S2/S5. P1, P2.                                                                          |
| latest | 2              | HIGH: makeindex style via rc gives a stale PDF                                                                                                                                                         | E: any rc makes the recipe opaque; `INDEXSTYLE`. F4.                                          |
| latest | 3              | MEDIUM: abort waits for cleanup                                                                                                                                                                        | E: I10. P3.                                                                                   |
| latest | 4              | MEDIUM: descendant test accepts natural exit                                                                                                                                                           | E: R1                                                                                         |
| latest | 5              | LOW: regular file accepted as a distribution dir                                                                                                                                                       | E: trees must be directories or `missing`. P17.                                               |

Messages 1 and 2 were logistics, not findings.

### 5.2 Items re-mapped in revision 2 (still carried)

| Items                                                  | Disposition                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| M5.C, M6.1                                             | E: snapshot, frozen evidence and C2. F1, F9, F20.           |
| M11.5                                                  | E: F17                                                      |
| M12–M15 recorder items                                 | E: strict parser, truncation fixtures and digests. P8, F17. |
| M11.7                                                  | E: P8                                                       |
| M3.6–7, M9–M11 and M15 supervision items, latest 1/3/4 | E: P1–P7, R1–R6                                             |

### 5.3 Revision-1 review (`8d2ae6f193`)

| #   | Finding                                              | Revision-4 element                                                 | Regression    |
| --- | ---------------------------------------------------- | ------------------------------------------------------------------ | ------------- |
| 1   | discovery race; backdated edit                       | snapshot, frozen evidence, post-run check                          | F9, F20       |
| 2   | absent-file lookups                                  | C3 over the generation; the universe                               | F10, F27      |
| 3   | interrupted dir; no provenance                       | clean seeds only; the seed list; outputs never seeded              | F14, F1, F21  |
| 4   | metadata-hidden edits; opaque rules; biber over HTTP | `(hash, mtimeS)` with a stat cache including ctime; opaque recipes | F15, F16, F3b |
| 5   | lock before publication; reused path                 | unique generations; staged hashing; commit under the lease         | P11, F19      |
| 6   | anchor exit ≠ group gone                             | release on every exit; acceptance probe (D5)                       | R6, P15       |
| 7   | lifecycle                                            | host lease (D6)                                                    | P12           |
| 8   | recorder regressions                                 | digests; fixtures                                                  | F17, P8       |
| 9   | line units                                           | §7                                                                 | —             |

### 5.4 Revision-2 re-review (`8de2e323c0`)

| #   | Finding                                                                               | Revision-4 element                                             | Regression                 |
| --- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------- |
| B1  | lookup target changed and restored mid-build, unrecorded, gave NO against a clean YES | D1 frozen snapshot; E2 frozen evidence                         | F20 (test gate)            |
| B2  | leftover `oldflag.tex` in the seed gave OLD against a cold CLEAN                      | E3 seed list. D2 hygiene is deleted.                           | F21a                       |
| B3  | `\pdffilemoddate`                                                                     | state `(hash, mtimeS)`; installation identity                  | F22                        |
| 4   | opaque recipes                                                                        | cold, never reused, whole-snapshot current check               | F4, F5, F16, F3b, F24, F29 |
| 5   | writers                                                                               | D5 threat model plus the acceptance probe; Windows never seeds | P15, P14, R5, R6           |
| 6   | lifecycle serialization                                                               | D6 host lease; persisted root compared on every ensure path    | P12                        |
| M/L | per-engine trees and helper identities, defaults, missing trees                       | §1.8                                                           | P9, P17, F25               |
| M/L | retry-exhaustion keys; viewer                                                         | §1.11, two keys plus header                                    | P16                        |
| M/L | artifact pinning; expired URLs; SyncTeX after retirement                              | §1.12                                                          | F26, P20                   |

### 5.5 Revision-3 review (`3ecda7bc6e`)

| #      | Decision or finding                                                                                                                                                                                  | Revision-4 element                                                                                                                 | Regression              |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| E1     | `openin_any=p` plus a sanitized env, so absolute and parent reads fail the same way every time                                                                                                       | `openin_any` is a no-op in TL 2026 (S17). Replaced by U over recorded reads, which fails deterministically; env sanitized (§1.6).  | F27a, F28, P21          |
| E1     | external roots cloned at a mapped path, exposed through TEXINPUTS                                                                                                                                    | `externalFolders` → `ext/<i>/` and search paths; excluded project directories cloned in place (§1.6)                               | F27b, F27d              |
| E1     | TEXMFHOME declared or hashed: pick and justify                                                                                                                                                       | fingerprinted in the stamp, together with `TEXMFVAR` and `TEXMFCONFIG` (§1.8)                                                      | F25, P9                 |
| E1     | outward symlinks                                                                                                                                                                                     | every link resolved into a copy; cycles fail (§1.5)                                                                                | F8                      |
| E1     | does bibtex respect `openin_any`? a biber data source outside the snapshot means opaque                                                                                                              | neither respects it (S17). Both reads are recorded, so U **rejects** them, which is stronger than opaque. URL sources stay opaque. | F27c, F3b               |
| E1     | user-facing behaviour                                                                                                                                                                                | `outside-input` with the path and the suggested folder and name (§1.6)                                                             | F27a                    |
| E1     | spikes: normal TEXMF lookups on three engines, bibtex, biber and makeindex                                                                                                                           | S17: all built with the sanitized env; S20: folder lookups                                                                         | F28                     |
| E2     | hashes and C3 from `gen/<id>/src/` after cloning; drop W; an out-of-band gate for F20                                                                                                                | §1.4, §1.5; `TestGate.afterSnapshot` and `afterRunExit`                                                                            | F20a–d                  |
| E3     | supported seed set; write down the list; aux fixed-point residual; test the v2 variant                                                                                                               | §1.7: by name plus `\@input`; hygiene deleted; residuals R3/R4 (S19)                                                               | F21a–e, P13             |
| E4     | opaque current check over the full snapshot and folders; opacity after a seeded run reruns cold                                                                                                      | §1.9                                                                                                                               | F29                     |
| E5     | kpsewhich: separate commands; candidate cnf files including missing ones; resolver identity; memo invalidation on TeX Live database, `ls-R`, config and install identity; effective maps; fontconfig | §1.8                                                                                                                               | P17, P9                 |
| E5     | mtime fidelity of `fs.cp` + FICLONE                                                                                                                                                                  | whole seconds; `copyFile(FICLONE)` + integer `utimes`, or `clonefile`; S18                                                         | P19                     |
| E5     | root on `paper_projects`                                                                                                                                                                             | persisted, re-inspected outside, rechecked under the lease (§3.3)                                                                  | P12                     |
| E5     | Windows seeding                                                                                                                                                                                      | never seeds (§2.5)                                                                                                                 | P14                     |
| E5     | per-key metadata; atomic resolve-and-pin versus retire; release on stream cancel; A after B and C; 410 after the last reader                                                                         | §1.12                                                                                                                              | P20, F26                |
| E5     | snapshot bounds on bytes; `.git` and `node_modules` excluded; cancel and ENOSPC cleanup; honest size                                                                                                 | §1.5, §7                                                                                                                           | P18                     |
| closed | D1 in-tree mid-build remove/restore; read-only `oldflag`; `ls-R`/touch date replays; D6 lease; pre-hook annotation; POSIX D5 seed gate                                                               | unchanged                                                                                                                          | F20, F18, F22, P12, P15 |

---

## 6. Test strategy

**Test gate.** `TestGate` is a service with `afterSnapshot(genId)` and `afterRunExit(genId)`, provided as a no-op layer in production. Tests provide a layer that mutates the live tree and then resolves. It's the only test seam in the compile job, and it makes the mid-build cases deterministic, with no racing against TeX.

### 6.1 Real TeX fixtures

These run on POSIX CI with TeX and are skipped when it's absent. Each goes through `ManuscriptService.compile` and asserts:

- whether TeX ran;
- the key;
- `current`;
- the PDF text;
- that nothing outside the active generation, `artifacts/` and `trash/` was written.

Fixtures F20 and F27–F29 also assert that **no `current: true` reply has PDF text that differs from a cold build of the live tree at reply time.**

| ID  | Fixture                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Assertions                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | plain + `\include` from a subdirectory + image                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | first build (A1); unrelated **edit** is a hit; unrelated **add** rebuilds; chapter edit; image delete runs TeX, and the old PDF is **not** republished (R3)                                                                                                                                                                          |
| F2  | BibTeX: two `.bib` files and a local `.bst`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | cited, uncited and `.bst` edits                                                                                                                                                                                                                                                                                                      |
| F3  | Biber with local data plus `.bbx`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | edits                                                                                                                                                                                                                                                                                                                                |
| F3b | Biber with an `http://127.0.0.1` source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | opaque; a changed response appears on the next compile; found after a seeded run → cold rerun                                                                                                                                                                                                                                        |
| F4  | makeindex `-s layout.ist` via `.latexmkrc`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | opaque, cold; a style edit, including one with mtime restored, appears                                                                                                                                                                                                                                                               |
| F5  | glossaries rc recipe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | opaque; a definition edit appears                                                                                                                                                                                                                                                                                                    |
| F6  | LuaLaTeX + fontspec + makeindex; Lua `io.open` data file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | a data edit appears                                                                                                                                                                                                                                                                                                                  |
| F7  | small thesis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | cold; hit (same key, no TeX); a section edit is one seeded `-g` run with timing recorded; the clean seed is byte-identical afterwards                                                                                                                                                                                                |
| F8  | paths: inward and outward file and directory links; a dangling link that later resolves; a link cycle; `alias/../x.tex`; a symlinked root; a case-insensitive volume; **root moved to a same-filename tree during a build**                                                                                                                                                                                                                                                                                                                                       | the snapshot holds no symlinks; the outward target edited at `afterSnapshot` gives OLD, then a recompile to NEW; the dangling→valid link rebuilds; the cycle gives an actionable error; an old-root result is never current                                                                                                          |
| F9  | edit `sub.tex` OLD→NEW at `afterSnapshot`: plain, and with mtime restored to 1700000000                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | **the first reply** is NEW and `current: true` (after an internal recompile), or `current: false`. Never OLD and current.                                                                                                                                                                                                            |
| F10 | `\IfFileExists`, `\openin` and `\input@path` targets created later; `\graphicspath{{first/}{second/}}` with `first/fig.pdf` added; local `lipsum.sty`                                                                                                                                                                                                                                                                                                                                                                                                             | the next compile shows the new file                                                                                                                                                                                                                                                                                                  |
| F11 | missing package fails, then the package is added to the project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | rebuild succeeds; the failed generation never seeds                                                                                                                                                                                                                                                                                  |
| F12 | abort mid-pass, then recompile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | seeds from the clean generation; no processes remain from the aborted group; the aborted generation is trashed                                                                                                                                                                                                                       |
| F13 | stamp: engine; rc; env; root move; external folders changed; TeX Live database touched; an effective map rewritten in place (fake TL layout)                                                                                                                                                                                                                                                                                                                                                                                                                      | empty generation each time                                                                                                                                                                                                                                                                                                           |
| F14 | killed after PARTIAL is written to a generated input                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | next compile shows COMPLETE                                                                                                                                                                                                                                                                                                          |
| F15 | same-size edit with mtime restored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | rebuild                                                                                                                                                                                                                                                                                                                              |
| F16 | rc with `add_cus_dep` reading a computed aux file name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | opaque; new content every time                                                                                                                                                                                                                                                                                                       |
| F17 | in the clean generation, delete `.fls`, or remove the `sub.tex` entry from the FDB; then edit `sub.tex`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | rebuild with the edit; seeding falls back to empty                                                                                                                                                                                                                                                                                   |
| F18 | un-rewritten clone of a read-only seed, `-g`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | run fails; seed unchanged. Rewritten clone: seed byte-identical.                                                                                                                                                                                                                                                                     |
| F19 | two runs with identical PDF/SyncTeX output and different logs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | two per-run logs                                                                                                                                                                                                                                                                                                                     |
| F20 | **test gate (E2, B1).** (a) create `opt.tex`, probed with `\IfFileExists`, at `afterSnapshot`. (b) edit `sub.tex` to NEW at `afterSnapshot`. (c) edit to NEW at `afterSnapshot`, restore OLD with its mtime at `afterRunExit`. (d) create and delete `opt.tex` at `afterSnapshot`.                                                                                                                                                                                                                                                                                | (a) recompile, then shows opt. (b) recompile, then NEW. (c) OLD and `current: true`. (d) equals a clean build of the snapshot, `current: true`.                                                                                                                                                                                      |
| F21 | **seed set (E3, S19).** (a) `oldflag.tex` producer removed. (b) aux macro writer removed. (c) `flag.aux` producer removed. (d) two-fixed-point aux document. (e) `\includeonly{ch1}` with a reference into `ch2`.                                                                                                                                                                                                                                                                                                                                                 | (a)–(c) seeded equals cold (CLEAN). (d) seeded OLD, cold CLEAN, Force rebuild CLEAN (R3). (e) the reference resolves from the saved aux (R4).                                                                                                                                                                                        |
| F22 | **B3:** `\pdffilemoddate{dep.tex}` printed; `touch dep.tex` to a different second                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | rebuild with the new date                                                                                                                                                                                                                                                                                                            |
| F23 | XeLaTeX: image edit; project-local `.otf` edited in place                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | both rebuild (S14)                                                                                                                                                                                                                                                                                                                   |
| F24 | project contains `texmf/ls-R`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | opaque                                                                                                                                                                                                                                                                                                                               |
| F25 | `TEXMFHOME` missing at the first build, created later with a shadowing `.sty`; a luaotfload cache write                                                                                                                                                                                                                                                                                                                                                                                                                                                           | the `.sty` gives an empty generation; the cache write doesn't change the stamp                                                                                                                                                                                                                                                       |
| F26 | artifacts: SyncTeX after its generation is retired; key A queried after B and C are published; a pinned slow range read while a prune runs; a request after the last reader releases a retired key                                                                                                                                                                                                                                                                                                                                                                | SyncTeX works with A's path map; the read completes; 410 with `{ latestKey, currentKey }` afterwards                                                                                                                                                                                                                                 |
| F27 | **universe (E1).** (a) absolute paths to an outside file, into the live project and into a declared folder's live location; Lua `io.open` of an absolute path; an absolute image. (b) a declared folder used by name (`\input`, image, `.bib`), with an edit, an add, and an edit at `afterSnapshot`. (c) bibtex `\bibliography{/abs/x}`; biber `\addbibresource{/abs/x.bib}`. (d) `\input{node_modules/x}`, undeclared and declared. (e) R1: `\IfFileExists{/abs/x}` false, then the file created. (f) R2: XeTeX `Path=/abs/` font; LuaTeX `io.lines("/abs/x")`. | (a), (c) `outside-input` naming the path, with the suggested folder and name; no PDF; never a seed. (b) works; the edit and add rebuild; the gate edit gives OLD, then NEW. (d) undeclared: TeX missing-file error with the hint; declared: found. (e) no rebuild until something else changes. (f) compile without `outside-input`. |
| F28 | **environment.** Server started with `TEXINPUTS`, `BIBINPUTS` and `BSTINPUTS` pointing at shadowing files; same-named `.sty` in the project, a folder and `TEXMFHOME`                                                                                                                                                                                                                                                                                                                                                                                             | the server env is ignored; lookup order is project, then folder, then installation                                                                                                                                                                                                                                                   |
| F29 | **opaque (E4).** rc rule reading `data.txt`, which isn't recorded; `data.txt` edited at `afterSnapshot`; remote biber source found after a seeded run                                                                                                                                                                                                                                                                                                                                                                                                             | whole-snapshot check fails, recompile shows the edit; the seeded result is discarded and a cold rerun from the same snapshot publishes                                                                                                                                                                                               |

### 6.2 Deterministic tests (no TeX)

| ID  | Test                                                                                                                                                                                                                                                                                                              | Kills mutation                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| P1  | exit, then every timer fires: zero kills                                                                                                                                                                                                                                                                          | no unreaped check                                                               |
| P2  | fake PGID reuse: no signals after exit; no signal decided by a probe                                                                                                                                                                                                                                              | probe-driven signalling                                                         |
| P3  | `outcome` never resolves; interrupt, cancel and timeout replies arrive anyway                                                                                                                                                                                                                                     | awaiting cleanup                                                                |
| P4  | anchor ignores release: one SIGKILL at 1 s while unreaped. External kill: stdin still closed.                                                                                                                                                                                                                     | no fallback; no release after a kill                                            |
| P5  | abort, then compile the same document: a new generation starts at once                                                                                                                                                                                                                                            | waiting on cleanup; reusing a directory                                         |
| P6  | signal requested from a microtask: deferred to a timer and re-checked                                                                                                                                                                                                                                             | synchronous signals                                                             |
| P7  | Windows: taskkill hangs or fails; no taskkill after leader exit                                                                                                                                                                                                                                                   | false success; taskkill after exit                                              |
| P8  | criterion, manifest, parser and U, property-based: fractional times, quoted/UNC/drive-relative paths, truncation before and between rules, header-less FDB, garbage; whole-second mtime; no hashing when stats are unchanged; racy entries and clock skew rehashed; scratch names; paths classified by `realpath` | a hit on invalid input; a C clause dropped; ctime ignored; a misclassified path |
| P9  | stamp: one case per field, including each helper, each tree, each fingerprint, each cnf candidate, each effective file, each fontconfig and biber candidate, a missing tree and the TeX Live database                                                                                                             | a field dropped                                                                 |
| P10 | post-run check: any change to a D entry, a shape, the stamp or an installation ctime gives a recompile; opaque checks the whole snapshot; 3 builds, then `current: false`                                                                                                                                         | publishing a stale result as current; unbounded retries                         |
| P11 | the generation's PDF is replaced during staging, and served bytes still hash to K; idempotent install; crash between install and commit                                                                                                                                                                           | hashing before the copy                                                         |
| P12 | lifecycle: a writer paused **before the hook** after T3's delete commit is refused or swept; delete and root change **between inspection and insertion**; an existing row with a stale persisted root; annotation create across a delete                                                                          | missing lease; root not compared on an ensure path                              |
| P13 | seed set: only the listed `<job>` names and the `\@input` chapter auxes are cloned; `flag.aux`, `oldflag.tex` and logs aren't; an `\@input` name with `..` or an absolute path is ignored; FDB rewrite verified                                                                                                   | seeding by extension; seeding everything                                        |
| P14 | seeding: a digest mismatch gives empty; a rewrite residue gives empty; only `CleanGeneration` can seed; **Windows never seeds**                                                                                                                                                                                   | seeding from unverified generations; seeding on Windows                         |
| P15 | acceptance probe: non-ESRCH at the deadline means no seed; ESRCH after zombie reaping means accepted; no signal ever follows                                                                                                                                                                                      | accepting without the probe; signalling on the probe                            |
| P16 | after retry exhaustion, the reply, snapshot, subscription events, `latest` route and `?current=1` agree on `current_key`, `latest_key` and the header                                                                                                                                                             | silent `current: false`                                                         |
| P17 | probe: one command per question; timeout, partial output, a non-directory tree and a non-file effective file are never memoized and give no hit; the memo is invalidated by each key field (a new cnf candidate, the TeX Live database, an `ls-R`, an effective file, resolver identity, env)                     | memoizing failures; a missing memo-key field                                    |
| P18 | snapshot: entry bound; byte bound; `ENOSPC` and `EIO` injected mid-copy; cancel mid-snapshot; a link cycle. No row references the generation, it's renamed to `trash/` and deleted, and startup GC sweeps leftovers.                                                                                              | no byte bound; partial generations left referenced or on disk                   |
| P19 | clone fidelity: on each clone path, the frozen mtime equals the source's in whole seconds, including a source mtime of `X.999999999`; a hit right after a build stays a hit                                                                                                                                       | `fs.cp({ preserveTimestamps })`; nanosecond comparison                          |
| P20 | artifact registry: interleavings of `resolveAndPin` and `retire` (property-based) never delete a pinned key; a stream abort releases; 410 only after the last release; A's SyncTeX after B and C uses A's path map                                                                                                | pin after an `await`; no release on abort; a per-build path map                 |
| P21 | env: every variable `kpsewhich --help-formats` names is removed or set by Papilot; tree variables pass through and are in the stamp                                                                                                                                                                               | an inherited search path                                                        |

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

| Mutation                                                       | Must be caught by |
| -------------------------------------------------------------- | ----------------- |
| run TeX against the live tree instead of the snapshot          | F20c              |
| compute C3 from the live tree after the run                    | F20a              |
| hash snapshot entries from the live tree                       | F20b              |
| drop C3                                                        | F10               |
| drop mtime from the state                                      | F22               |
| compare mtime in nanoseconds, or clone with `fs.cp` timestamps | P19               |
| ignore ctime                                                   | F15, F9           |
| drop U, or classify paths lexically                            | F27a, F27c, P8    |
| inherit search paths from the server environment               | F28, P21          |
| expose a declared folder's live directory instead of its clone | F27b              |
| copy symlinks verbatim                                         | F8                |
| seed by extension instead of by name                           | F21c, P13         |
| seed the whole `out/`                                          | F21a, P13         |
| seed from the last generation instead of the clean one         | F14, F11          |
| keep the clone's `main.pdf`                                    | F1                |
| skip the FDB rewrite or read-only                              | F18               |
| hash before staging                                            | P11               |
| commit without the lease                                       | P12               |
| one path map per build instead of per key                      | F26, P20          |
| pin after an `await`                                           | P20               |
| treat an rc as exact, or check only D for opaque recipes       | F4, F16, F29      |
| keep a seeded result after opacity is found                    | F29, F3b          |
| treat a URL source as exact                                    | F3b               |
| drop the font rule                                             | F23               |
| drop the TEXMFHOME fingerprint                                 | F25               |
| memoize a failed probe, or drop a memo-key field               | P17               |
| accept without ESRCH                                           | P15               |
| seed on Windows                                                | P14               |
| drop `INDEXSTYLE`                                              | F4                |
| drop the subdirectory mirror                                   | F1                |
| no byte bound; no cleanup on `ENOSPC`                          | P18               |

---

## 7. Simplicity

Physical lines throughout. Today compiler.ts has 1,487 and ManuscriptService.ts 3,176, for **4,663** (4,340 non-blank). Revision 3's estimate of ≈ 4,050 left out the probe split, the universe check, link resolution, byte bounds, per-key artifact rows and the opaque whole-snapshot check. This estimate includes them.

| Remove or replace                                                                        | Today | Replacement (estimate)                                                                                                                   |
| ---------------------------------------------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `compiler.ts:402-717` termination                                                        | 316   | supervisor with the acceptance probe ~190                                                                                                |
| `compiler.ts:786-1226` path containment, kpsewhich exemption, `collectBuildDependencies` | 441   | strict FDB/`.fls` parse, read set, D, U ~220                                                                                             |
| `compiler.ts:1227-1487` `compileLatex`                                                   | 261   | `startLatexmk` with the sanitized environment ~170                                                                                       |
| (new, latex package)                                                                     | —     | snapshot (walk, link resolution, exclusions, bounds, fidelity, frozen walk, trash) and seeding by name ~230                              |
| (new, latex package)                                                                     | —     | input state (live walks, stat cache, criterion, post-run check incl. opaque) ~190                                                        |
| (new, latex package)                                                                     | —     | installation identity (PATH lookups, probe commands and memo, cnf/`ls-R`/tlpdb/maps, fontconfig and biber candidates, fingerprints) ~230 |
| `ManuscriptService.ts:154-551` manifest and freshness                                    | 398   | manifest store and hit ~110                                                                                                              |
| `ManuscriptService.ts:1226-1282` ensure                                                  | 57    | ~45, with the persisted root                                                                                                             |
| `ManuscriptService.ts:1647-1930` `tryStartPending`                                       | 284   | compile job ~200                                                                                                                         |
| `ManuscriptService.ts:2002-2427` runner exit                                             | 426   | publication with per-key rows and the pin registry ~260                                                                                  |
| lifecycle generation map                                                                 | ~25   | lease helper ~25                                                                                                                         |
| (new)                                                                                    | —     | external folders setting ~30                                                                                                             |

**Estimate:**

| Part                                                       | Lines                           |
| ---------------------------------------------------------- | ------------------------------- |
| latex package (469 kept + ~1,230 new)                      | ~1,700                          |
| ManuscriptService.ts (~1,986 kept + ~670 new)              | ~2,650                          |
| **Total**                                                  | **≈ 4,350 physical**, −7%, ±10% |
| host lease patch (outside the two files)                   | ~40                             |
| contracts (`externalFolders`, `outside-input`, key fields) | ~30                             |

At the top of the ±10% band the line count is level with today. The real reduction is in risk surface. These all go:

- the kpsewhich exemption;
- path canonicalization and containment;
- revision 2's live validation and revision 3's pre-clone walk;
- hygiene;
- live symlinks in the snapshot;
- the generation counter, the ensure retries and the tombstone table;
- every mutable reused directory.

About 1,000 lines of recorder and kpsewhich tests are replaced by §6. A native directory-clone binding, if adopted (§8.1), adds about 60 lines of C plus build glue.

---

## 8. Open questions

Only questions that change the design are listed. Each has a recommendation; the others are settled.

1. **Snapshot cost off APFS, and a native directory clone.** Per-file cloning costs about 0.1 ms per entry plus bytes where reflinks are missing; ext4 and NTFS weren't measurable here. A native `clonefile(2)` binding is 58–71 ms for 8,902 entries. But it copies excluded directories and links verbatim, so it would clone subtrees free of excluded names and then resolve links in a fix-up pass. **Recommendation:** ship per-file `copyFile(FICLONE)`; measure ext4 and NTFS in CI (S16); add the binding only if typical projects exceed a few thousand entries.
2. **Large workspaces.** `node_modules` and VCS directories are now excluded, and the bounds fail with a named directory. **Recommendation:** ship as is, and revisit with real data.
3. **OS read confinement** to close R1 and R2: Seatbelt (`sandbox-exec`) on macOS, Landlock on Linux. Windows has no equivalent. Each needs a per-platform allow-list for the TeX trees, fonts, Perl and biber's unpack cache, and a profile bug breaks compiles. **Recommendation:** not in Phase 1. U plus the pinned residual tests; revisit if R2 shows up in practice.
4. **Absolute paths into declared folders.** They could be accepted by proving the live file unchanged across the build (equal `ino, size, mtimeNs, ctimeNs` at clone time and after the run) and using the frozen hash. **Recommendation:** no for Phase 1. One mechanism is enough, the hint gives the exact replacement, and this can be added later without changing anything else.
5. **`\includeonly`.** Keep LaTeX's semantics, or force cold semantics by not seeding excluded chapters' aux (which needs `\includeonly` parsing). **Recommendation:** keep LaTeX's semantics (R4, F21e); users rely on it.
6. **Host lease** is an upstream patch to T3 (`serverExtensions` plus the `server.ts` adapter). **Recommendation:** yes. It's about 40 lines, recorded in `UPSTREAM_PATCHES.md`.
7. **Windows:** a Job Object would allow seeding, and `ctime` maps to ChangeTime. **Recommendation:** never seed on Windows until a Windows CI test proves the Job Object kills the tree; ChangeTime is gated on the same CI.
8. **Migration:** forward-only `004`, or a squash. **Recommendation:** forward-only.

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

The spikes ran in scratch directories outside the repo, and none are committed. `gen.py` builds the thesis fixture (§1.13). Revision-1 spikes A1–K4 are described in revision 1 (`8d2ae6f193`).

| Spike | Steps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Result                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1    | cold build of the thesis, then rerun                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 6.5–6.9 s (4 pdflatex, 3 bibtex, 3 makeindex); up to date in 0.13 s                                                                                                                                                                                                                                                                                                                                                            |
| S2    | clone a generation at a new path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `cp -c` 22 ms, `cp` 53 ms (44 MB). Rules embed the out-dir path, so 3.2 s of reruns.                                                                                                                                                                                                                                                                                                                                           |
| S3    | clone plus FDB path rewrite                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 0.13 s up to date. Section edit: 1.77 s incremental, 1.70 s `-g`. `.bib` edit: 1.57 s / 2.17 s. Seed untouched.                                                                                                                                                                                                                                                                                                                |
| S4    | clone without rewrite and `-g`; clone with the FDB deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | latexmk ran bibtex and makeindex **on the seed's paths, modifying the seed**                                                                                                                                                                                                                                                                                                                                                   |
| S5    | seeded clone (rewrite, drop `.fls`/`.log`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 0.13 s; `-g` with no change 1.64 s; `-g` section edit 1.66 s                                                                                                                                                                                                                                                                                                                                                                   |
| S6    | read-only seed with an un-rewritten clone, `-g`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | exit 12; seed not modified                                                                                                                                                                                                                                                                                                                                                                                                     |
| S7    | same-size edit, then `touch -t 2023…`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | mtime 1699938800; ctime moved forward                                                                                                                                                                                                                                                                                                                                                                                          |
| S8    | LuaLaTeX reads `data.txt` via `io.open`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | recorded in the `.fls` and FDB; an edit reruns (`luatex-core.lua`)                                                                                                                                                                                                                                                                                                                                                             |
| S9    | Node walk with lstat; stat and sha256 of D                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 274 entries 4.2 ms warm, 11.6 ms cold; 11,834 entries 185–203 ms warm. 322 recorded paths: stat ≈ 1 ms; sha256 of 53 MB in 23–49 ms.                                                                                                                                                                                                                                                                                           |
| S10   | seeded clone with outputs removed, `-g`, section edit                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 1.75 s; fresh PDF and SyncTeX                                                                                                                                                                                                                                                                                                                                                                                                  |
| S11   | snapshot cost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | thesis (274 entries, 51 MB): directory `clonefile` 1.5–1.9 ms, `cp -c` 36–38 ms, Node `fs.cp` FICLONE 63–174 ms, `cp` 116–123 ms, `fs.cp` copy 70–82 ms. 8,902 entries / 173 MB on the same volume: directory `clonefile` 58–71 ms, `cp -c` 1.10–1.24 s, `ditto --clone` 1.35 s, `fs.cp` 1.0–2.1 s, `cp` 2.5–2.6 s. Cross-volume from a loaded disk image: 141–167 s. A live edit after the clone doesn't affect the snapshot. |
| S12   | thesis built in `gen/A/src`, then seeded `gen/B` (fresh snapshot, out cloned and rewritten, outputs dropped), `-g`, section edit                                                                                                                                                                                                                                                                                                                                                                                             | 3 rule runs, edit present. FDB: 241 relative source paths, none absolute into `src/`. SyncTeX `Input:` is `<gen>/src/./main.tex`.                                                                                                                                                                                                                                                                                              |
| S13   | `oldflag.tex` producer removal with a full `out/` seed                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | v1: OLD; v2 seeded: OLD; v2 cold: CLEAN                                                                                                                                                                                                                                                                                                                                                                                        |
| S14   | XeLaTeX with fontspec (file-named `.otf`) and a PNG                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | FDB rules `xelatex`, then `xdvipdfmx` (source only the `.xdv`). Image recorded in the `.fls`; **font file not recorded**.                                                                                                                                                                                                                                                                                                      |
| S15   | `kpsewhich -engine=… -expand-var=… -show-path=tex -show-path=bib`                                                                                                                                                                                                                                                                                                                                                                                                                                                            | ≈ 70 ms per call. Repeated `-var-value` flags print one value only, which is why revision 4 uses separate commands.                                                                                                                                                                                                                                                                                                            |
| S16   | (planned for implementation) Windows and ext4 snapshot cost; Windows ctime                                                                                                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                                                                                                                                                                                              |
| S17   | `openin_any=p openout_any=p TEXMFOUTPUT=<out> shell_escape=f`, with `TEXINPUTS`, `BIBINPUTS`, `BSTINPUTS` and `INDEXSTYLE` unset. Fixtures: pdfLaTeX + bibtex + makeindex + hyperref + PNG; LuaLaTeX + fontspec + `io.open`; XeLaTeX + fontspec + PNG; biber local; biber absolute; bibtex absolute; `\IfFileExists` + `\input` of an absolute and a `../` path. Gap probes: pdfTeX file primitives and an absolute image; XeTeX file primitives and a `Path=` font; LuaTeX `lfs.attributes`, `io.lines` and a `Path=` font. | All built (rc 0). **Every absolute and `../` read succeeded**: `texmf.cnf:698-712` documents `openin_any` as a no-op since 2026. Recorded: all TeX opens and file primitives, the absolute image, Lua `io.open`, bibtex/biber sources (FDB), the LuaTeX `Path=` font (FDB, from the log). **Not recorded:** the XeTeX `Path=` font, Lua `lfs.attributes` and `io.lines`.                                                       |
| S18   | source mtimes with random nanoseconds; clones by directory `clonefile`, `cp -c`, Node `fs.cp({ preserveTimestamps, mode: FICLONE })`, and `copyFile(FICLONE)` + `utimes(float)`                                                                                                                                                                                                                                                                                                                                              | `clonefile` and `cp -c`: exact. `fs.cp`: −91 to +11 ns. `copyFile` + `utimes`: +11 to +205 ns. Whole seconds were preserved in the sample, but double rounding (238 ns ulp at 1.8 × 10⁹ s) can cross a second.                                                                                                                                                                                                                 |
| S19   | v1 built in `gen/A`; `gen/B` seeded with v2; `gen/C` cold with v2. Variants: `oldflag.tex`, aux macro, `flag.aux`, two fixed points, `\includeonly`                                                                                                                                                                                                                                                                                                                                                                          | The §1.7 table. With an extension-only list, `flag.aux` gave seeded OLD; with names plus `\@input` it gave CLEAN. `<job>.aux` lists chapters as `\@input{ch1.aux}`.                                                                                                                                                                                                                                                            |
| S20   | `TEXINPUTS=<ext>:`, `BIBINPUTS=<ext>:`: `\input{shared}`, `\includegraphics{g}`, `\bibliography{ext}`, `\addbibresource{ext.bib}`; `kpsewhich -show-path=cnf`, `-all texmf.cnf`                                                                                                                                                                                                                                                                                                                                              | All resolved; recorded paths point into the folder. The cnf path has 22 directories, 2 of which hold a `texmf.cnf`. Resolver `/Library/TeX/texbin/kpsewhich` → `/usr/local/texlive/2026/bin/universal-darwin/kpsewhich`.                                                                                                                                                                                                       |
| S21   | walk `TEXMFHOME`, `TEXMFVAR` (with and without `luatex-cache`), `TEXMFCONFIG` and the macOS font dirs; 26 separate `kpsewhich` commands in parallel, ×3                                                                                                                                                                                                                                                                                                                                                                      | `TEXMFHOME`/`TEXMFCONFIG` missing; `TEXMFVAR` 19 entries in 0.4 ms (all in `luatex-cache`); font dirs 390 entries in 1.4 ms. 26 commands: 423–463 ms wall; one alone: 70 ms. `dvipdfmx.cfg` resolves only with `-format='other text files'`.                                                                                                                                                                                   |
