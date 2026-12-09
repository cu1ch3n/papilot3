# `@papilot/server`

Papilot's server extension for T3 Code: isolated `papilot.sqlite` persistence, the `latexmk` compile pipeline (see [Compiling manuscripts](../../docs/papilot/compile-cache-design.md)), SyncTeX and reading anchor services, PDF annotations, and authenticated artifact HTTP routes.

## Trust Model: Project `latexmkrc` and TeX Compilation

Papilot preserves support for project-local `latexmkrc` / `.latexmkrc` files for parity with Papilot 0.15 and Overleaf. Because `latexmk` evaluates `latexmkrc` as Perl code under the server OS user:

- **Workspace-only trust boundary**: Opening and compiling a registered LaTeX workspace carries the same trust boundary as running local build tools or coding agents in that repository. Only register and compile trusted paper workspaces.
- **Canonical path confinement**: Both auto-detected (`findLatexmkrc`) and caller-configured (`papilot.paper.configure`) `latexmkrc` paths are canonicalized via `realpath` and required to resolve to a regular file strictly inside the project's `workspaceRoot`. Caller-supplied absolute paths and symlinks pointing outside the workspace are rejected at configuration time and again immediately before compilation.
- **Shell-escape disabled by default**: `latexmk` is always invoked with `-norc` (ignoring user/system rc files) and `-no-shell-escape` unless explicitly enabled. Note that a project-local `latexmkrc` itself still runs as Perl within `latexmk` and can modify `latexmk` Perl configuration variables, which is why workspace trust is required.
- **Root document validation**: Root `.tex` documents must resolve canonically to a regular `.tex` file inside the workspace and are always passed to `latexmk` as unambiguous `./<relative>.tex` paths, preventing CLI option injection from filenames beginning with `-`.
- **Canonical file reads**: All workspace reads (outline traversal, SyncTeX forward/inverse lookups, source excerpts, and reading anchor capture/resolution) verify canonical `realpath` containment inside `workspaceRoot` before opening any file.
- **Authorization**: Workspace-file-reading RPCs (`papilot.manuscript.get`, `papilot.manuscript.subscribe`, `papilot.manuscript.documents`, `papilot.outline.get`, `papilot.synctex.*`, `papilot.anchors.resolve`) consistently require `filesystem:read`; mutations require `orchestration:operate` or `settings:write`; HTTP PDF/SyncTeX artifact routes require authenticated `orchestration:read` and verify the project still exists.
